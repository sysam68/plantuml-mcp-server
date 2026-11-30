import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
const INTERACTIVE_CLIENTS = [
    'mcp-dcs-plantuml', // legacy migration client
    'anthropic-claude',
    'openai-chatgpt',
    'mcp-inspector',
];
const SCOPE = 'plantuml:render';
const REQUIRED_GROUP = 'users';
const MAX_TOKEN_LIFETIME_SECONDS = 60 * 60;
const CLOCK_SKEW_SECONDS = 60;
const AUDIENCES = [
    'https://mcp-servers.fmpn.fr/plantuml/api/mcp',
    'https://mcp-servers.shared.mpn/plantuml/api/mcp',
];
function normalizeScopes(payload) {
    const normalized = new Map();
    for (const claimName of ['scope', 'scp']) {
        if (!(claimName in payload))
            continue;
        const value = payload[claimName];
        const scopes = typeof value === 'string'
            ? value.split(/\s+/).filter(Boolean)
            : Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0 && !/\s/.test(item))
                ? value
                : undefined;
        if (!scopes?.length)
            return undefined;
        normalized.set(claimName, scopes);
    }
    if (normalized.size === 0)
        return undefined;
    const scope = normalized.get('scope');
    const scp = normalized.get('scp');
    if (scope && scp && (scope.length !== scp.length || scope.some((item) => !scp.includes(item))))
        return undefined;
    return [...(scope ?? scp)];
}
function denied(status, reason) {
    console.warn(JSON.stringify({ event: 'oidc_authorization_denied', status, reason }));
    return { status };
}
function checkedUrl(value, label, allowLoopbackHttp) {
    if (!value)
        throw new Error(`${label} is required`);
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== 'https:' && !(allowLoopbackHttp && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
        throw new Error(`${label} must be an HTTPS URL without credentials, query or fragment`);
    }
    return url;
}
export class ResourceAuthorization {
    mode;
    issuer;
    audiences;
    resource;
    metadataPath;
    allowLoopbackHttp;
    jwks;
    constructor(mode, host, transport, env = process.env) {
        this.mode = mode;
        this.allowLoopbackHttp = env.MCP_OIDC_ALLOW_INSECURE_LOOPBACK === 'true';
        if (this.allowLoopbackHttp && transport !== 'stdio' && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
            throw new Error('MCP_OIDC_ALLOW_INSECURE_LOOPBACK requires a loopback bind');
        }
        if (mode === 'none') {
            if (transport !== 'stdio' && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
                throw new Error('MCP_AUTH_MODE=none requires a loopback bind');
            }
            return;
        }
        if (mode !== 'oidc' || transport === 'stdio')
            throw new Error('HTTP and SSE require MCP_AUTH_MODE=oidc; stdio requires explicit none');
        this.issuer = checkedUrl(env.OIDC_ISSUER_URL, 'OIDC_ISSUER_URL', this.allowLoopbackHttp).toString().replace(/\/$/, '');
        this.resource = checkedUrl(env.MCP_RESOURCE_URL, 'MCP_RESOURCE_URL', this.allowLoopbackHttp).toString().replace(/\/$/, '');
        this.audiences = (env.OIDC_AUDIENCES ?? '').split(',').map((value) => value.trim()).filter(Boolean);
        if (this.audiences.length !== AUDIENCES.length || !AUDIENCES.every((value) => this.audiences.includes(value))) {
            throw new Error('OIDC_AUDIENCES must contain the public and internal PlantUML audiences');
        }
        if (!AUDIENCES.includes(this.resource))
            throw new Error('MCP_RESOURCE_URL must be a PlantUML resource');
        this.metadataPath = `/.well-known/oauth-protected-resource${new URL(this.resource).pathname.replace(/\/$/, '')}`;
    }
    metadata(req, res, pathname) {
        if (this.mode !== 'oidc' || req.method !== 'GET' || pathname !== this.metadataPath)
            return false;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ resource: this.resource, authorization_servers: [this.issuer], scopes_supported: [SCOPE], bearer_methods_supported: ['header'] }));
        return true;
    }
    async authorize(req) {
        if (this.mode === 'none')
            return { status: 200, principal: 'local' };
        const match = /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(req.headers.authorization ?? '');
        if (!match)
            return denied(401, 'missing_bearer_token');
        try {
            if (!this.jwks) {
                const discovery = await fetch(`${this.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
                if (!discovery.ok)
                    return denied(401, 'discovery_unavailable');
                const metadata = await discovery.json();
                if (metadata.issuer !== this.issuer)
                    return denied(401, 'discovery_issuer_mismatch');
                const uri = checkedUrl(metadata.jwks_uri, 'jwks_uri', this.allowLoopbackHttp);
                if (uri.origin !== new URL(this.issuer).origin)
                    return denied(401, 'jwks_origin_mismatch');
                this.jwks = createRemoteJWKSet(uri, { timeoutDuration: 5000 });
            }
            const { payload } = await jwtVerify(match[1], this.jwks, {
                issuer: this.issuer, audience: this.audiences, algorithms: ['RS256', 'ES256'], requiredClaims: ['exp', 'iat', 'nbf', 'jti'],
            });
            const audiences = typeof payload.aud === 'string'
                ? [payload.aud]
                : Array.isArray(payload.aud) && payload.aud.every((audience) => typeof audience === 'string')
                    ? payload.aud
                    : [];
            if (typeof payload.jti !== 'string' || !payload.jti.trim())
                return denied(401, 'missing_token_id');
            if (!audiences.some((audience) => this.audiences.includes(audience)))
                return denied(401, 'audience_mismatch');
            if (typeof payload.iat !== 'number' || typeof payload.nbf !== 'number' || typeof payload.exp !== 'number' ||
                payload.iat > payload.nbf + CLOCK_SKEW_SECONDS || payload.nbf > payload.exp ||
                payload.exp - payload.iat > MAX_TOKEN_LIFETIME_SECONDS + CLOCK_SKEW_SECONDS)
                return denied(401, 'invalid_token_lifetime');
            const clientId = payload.client_id;
            const authorizedParty = payload.azp;
            const client = clientId ?? authorizedParty;
            const scopes = normalizeScopes(payload);
            if (typeof payload.sub !== 'string' || !payload.sub.trim())
                return denied(403, 'missing_subject');
            if (typeof client !== 'string' || !INTERACTIVE_CLIENTS.includes(client) ||
                (clientId !== undefined && clientId !== client) || (authorizedParty !== undefined && authorizedParty !== client)) {
                return denied(403, 'client_mismatch');
            }
            if (!Array.isArray(payload.groups) || !payload.groups.every((group) => typeof group === 'string'))
                return denied(403, 'invalid_groups_claim');
            if (!payload.groups.includes(REQUIRED_GROUP))
                return denied(403, 'required_group_missing');
            if (!scopes)
                return denied(403, 'invalid_scope_claim');
            if (!scopes.includes(SCOPE))
                return denied(403, 'required_scope_missing');
            return { status: 200, principal: createHash('sha256').update(JSON.stringify([payload.sub, client])).digest('hex') };
        }
        catch {
            return denied(401, 'token_verification_failed');
        }
    }
    reject(res, status) {
        const metadata = `${new URL(this.resource).origin}${this.metadataPath}`;
        const error = status === 401 ? 'invalid_token' : 'insufficient_scope';
        res.writeHead(status, { 'Content-Type': 'text/plain', 'WWW-Authenticate': `Bearer resource_metadata="${metadata}", error="${error}"` });
        res.end(status === 401 ? 'Unauthorized' : 'Forbidden');
    }
}
//# sourceMappingURL=auth.js.map
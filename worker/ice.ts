/**
 * /api/ice — STUN / TURN サーバーの一覧を返す
 *
 * - STUN: Cloudflare の公開 STUN サーバー（無料・認証なし）
 * - TURN:
 *   1. 有志 TURN プール (TURN_POOL_JSON) が設定されていれば、ノードを選んで HMAC-SHA1 で時限認証を発行
 *   2. なければ Cloudflare Realtime TURN (TURN_KEY_ID / TURN_KEY_API_TOKEN) を使用
 *   どちらも未設定のときは STUN だけを返す。
 */

/** 発行する TURN 認証情報の有効時間 (秒)。クライアントの EXPIRY_MARGIN_MS (1時間) より十分長くする */
export const CREDENTIAL_TTL_SECONDS = 4 * 60 * 60;

const STUN_SERVER = { urls: ['stun:stun.cloudflare.com:3478'] };

const CLOUDFLARE_TURN_URLS = [
	'turn:turn.cloudflare.com:3478?transport=udp',
	'turn:turn.cloudflare.com:3478?transport=tcp',
	'turns:turn.cloudflare.com:443?transport=tcp'
];
export interface TurnPoolNode {
	id: string;
	host: string;
	secret: string;
	port?: number;
	tlsPort?: number;
	enabled?: boolean;
}

export interface IceEnv {
	/** 有志 coturn ノード一覧の JSON 文字列 (Secret) */
	TURN_POOL_JSON?: string;
	TURN_KEY_ID?: string;
	TURN_KEY_API_TOKEN?: string;
	/** 'true' にすると、空の一覧を返す（自動テスト用） */
	ICE_DISABLED?: string;
}

interface IceServer {
	urls: string[];
	username?: string;
	credential?: string;
}

export interface IceResponse {
	iceServers: IceServer[];
	/** 認証情報の有効時間 (秒) */
	ttl: number;
	/** TURN (中継) が使えるか */
	relay: boolean;
}

function parseTurnPool(raw?: string): TurnPoolNode[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(n): n is TurnPoolNode =>
				typeof n === 'object' &&
				n !== null &&
				typeof (n as TurnPoolNode).host === 'string' &&
				typeof (n as TurnPoolNode).secret === 'string' &&
				(n as TurnPoolNode).enabled !== false
		);
	} catch {
		return [];
	}
}

/** ルーム番号があれば同じルームで同じノードを優先選択し、なければランダムに選ぶ */
function pickPoolNode(nodes: TurnPoolNode[], roomCode?: string): TurnPoolNode | null {
	if (nodes.length === 0) return null;
	if (roomCode && /^\d{6}$/.test(roomCode)) {
		const index = Number.parseInt(roomCode, 10) % nodes.length;
		return nodes[index];
	}
	return nodes[Math.floor(Math.random() * nodes.length)];
}

/** coturn の use-auth-secret 仕様で時限付き認証情報を生成 (HMAC-SHA1 + Base64) */
async function issuePoolTurnServer(node: TurnPoolNode, roomCode?: string): Promise<IceServer> {
	const expiry = Math.floor(Date.now() / 1000) + CREDENTIAL_TTL_SECONDS;
	const label = roomCode && /^\d{6}$/.test(roomCode) ? `room-${roomCode}` : 'guest';
	const username = `${expiry}:${label}`;

	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(node.secret),
		{ name: 'HMAC', hash: 'SHA-1' },
		false,
		['sign']
	);
	const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(username));
	const credential = btoa(String.fromCharCode(...new Uint8Array(signature)));

	const port = node.port ?? 3478;
	const tlsPort = node.tlsPort ?? 443;
	return {
		urls: [
			`turn:${node.host}:${port}?transport=udp`,
			`turn:${node.host}:${port}?transport=tcp`,
			`turns:${node.host}:${tlsPort}?transport=tcp`
		],
		username,
		credential
	};
}

/** Cloudflare Realtime TURN から認証情報を発行してもらう。失敗したら null */
async function issueCloudflareTurnServer(env: IceEnv, fetcher: typeof fetch): Promise<IceServer | null> {
	if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return null;

	try {
		const response = await fetcher(
			`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
			{
				method: 'POST',
				headers: {
					Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
					'Content-Type': 'application/json'
				},
				body: JSON.stringify({ ttl: CREDENTIAL_TTL_SECONDS })
			}
		);
		if (!response.ok) return null;

		const data = (await response.json()) as { iceServers?: IceServer[] };
		const turn = data.iceServers?.find(
			(server) => typeof server.username === 'string' && typeof server.credential === 'string'
		);
		if (!turn?.username || !turn.credential) return null;

		return { urls: CLOUDFLARE_TURN_URLS, username: turn.username, credential: turn.credential };
	} catch {
		return null;
	}
}

/** STUN / TURN サーバーの一覧を組み立てる */
export async function buildIceResponse(
	env: IceEnv,
	fetcher: typeof fetch = fetch,
	roomCode?: string
): Promise<IceResponse> {
	if (env.ICE_DISABLED === 'true') {
		return { iceServers: [], ttl: CREDENTIAL_TTL_SECONDS, relay: false };
	}

	const poolNodes = parseTurnPool(env.TURN_POOL_JSON);
	const selectedNode = pickPoolNode(poolNodes, roomCode);

	let turn: IceServer | null = null;
	if (selectedNode) {
		turn = await issuePoolTurnServer(selectedNode, roomCode);
	}
	if (!turn) {
		turn = await issueCloudflareTurnServer(env, fetcher);
	}

	return {
		iceServers: turn ? [STUN_SERVER, turn] : [STUN_SERVER],
		ttl: CREDENTIAL_TTL_SECONDS,
		relay: turn !== null
	};
}

export function isSameSiteRequest(request: Request): boolean {
	const site = request.headers.get('Sec-Fetch-Site');
	return site === null || site === 'same-origin';
}

export async function handleIce(request: Request, env: IceEnv): Promise<Response> {
	if (request.method !== 'GET') {
		return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { Allow: 'GET' } });
	}
	if (!isSameSiteRequest(request)) {
		return Response.json({ error: 'forbidden' }, { status: 403 });
	}
	const roomCode = new URL(request.url).searchParams.get('room') ?? undefined;
	return Response.json(await buildIceResponse(env, fetch, roomCode), {
		headers: { 'Cache-Control': 'no-store' }
	});
}

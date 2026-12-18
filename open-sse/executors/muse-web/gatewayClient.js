// Minimal muse.ai gateway client over the Hatch Noise transport.
//
// muse.ai exposes NO plain-HTTP route for conversation listing or deletion:
// `GET /api/session/list` and `POST /api/session/delete` exist only inside the
// per-VM gateway, reachable through `wss://hatch.metaaivm.com/v1/noise` after a
// Noise_XX_25519_AESGCM_SHA256 handshake. This module implements that handshake
// and the protobuf envelope chain with Node builtins (`node:crypto`) plus the
// already-installed `ws` package — no Playwright, no extra dependencies.
//
// Envelope chain (outermost first):
//   NoiseTransportFrame { chunk_id, chunk_index, total_chunks, payload }
//     -> ServiceRequest { service, payload }            (service 0 = DAEMON)
//       -> ServiceFrame { stream_id, oneof request|response|body_chunk|reset }
//         -> ApplicationRequest { verb, path, headers, body, end_body }
//
// The gateway only serves `/api/*` routes for SERVICE_DAEMON (0); the sentinel
// and vault services reject application paths with 403.

import crypto from "node:crypto";

const NOISE_PROTOCOL = "Noise_XX_25519_AESGCM_SHA256";
const HASHLEN = 32;
const TAG_LEN = 16;
const SERVICE_DAEMON = 0;
const NOISE_WS_HOST = "wss://hatch.metaaivm.com/v1/noise";
const HATCH_APP_ID = "hatch-web";
const HATCH_APP_VERSION = "2";

// ── small crypto helpers ────────────────────────────────────────────────────

const hmacSha256 = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
const sha256 = (...parts) => crypto.createHash("sha256").update(Buffer.concat(parts)).digest();

function hkdfTwoKeys(chainingKey, ikm) {
  const tempKey = hmacSha256(chainingKey, ikm);
  const first = hmacSha256(tempKey, Buffer.from([1]));
  const second = hmacSha256(tempKey, Buffer.concat([first, Buffer.from([2])]));
  return [first, second];
}

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

function generateX25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  return {
    publicKey: Buffer.from(publicKey.export({ type: "spki", format: "der" }).subarray(-32)),
    privateKey: Buffer.from(privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32)),
  };
}

function x25519Dh(privateKeyRaw, publicKeyRaw) {
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, privateKeyRaw]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, publicKeyRaw]),
    format: "der",
    type: "spki",
  });
  return crypto.diffieHellman({ privateKey, publicKey });
}

// The web client builds the GCM nonce as two big-endian uint32 words at byte
// offsets 4 and 8 (`DataView.setUint32(..., false)`), which differs from the
// little-endian layout of most Noise implementations. Alice/Bob counters stay
// small, but the layout matters for anything above nonce 1.
function cipherState(key, label) {
  let counter = 0n;
  const nextNonce = () => {
    const nonce = Buffer.alloc(12);
    nonce.writeUInt32BE(Number(counter >> 32n), 4);
    nonce.writeUInt32BE(Number(counter & 0xffffffffn), 8);
    counter += 1n;
    return nonce;
  };

  return {
    hasKey: Boolean(key),
    encrypt(ad, plaintext) {
      if (!key) return Buffer.from(plaintext);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, nextNonce());
      cipher.setAAD(ad);
      return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    },
    decrypt(ad, ciphertext) {
      if (!key) return Buffer.from(ciphertext);
      if (ciphertext.length < TAG_LEN) {
        throw new Error(`${label}: ciphertext shorter than auth tag`);
      }
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, nextNonce());
      decipher.setAAD(ad);
      decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_LEN));
      return Buffer.concat([
        decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_LEN)),
        decipher.final(),
      ]);
    },
  };
}

// ── Noise_XX initiator ──────────────────────────────────────────────────────

function createHandshake() {
  const protocolName = Buffer.alloc(HASHLEN);
  Buffer.from(NOISE_PROTOCOL, "ascii").copy(protocolName);

  let chainingKey = Buffer.from(protocolName);
  // The web client seeds the handshake hash with the protocol name then mixes
  // an empty prologue: h = SHA256(SHA256(name) hashed over an empty buffer).
  let handshakeHash = sha256(protocolName, Buffer.alloc(0));
  let cipher = cipherState(null, "handshake");
  const ephemeral = generateX25519();
  const staticKeys = generateX25519();

  const mixHash = (data) => {
    handshakeHash = sha256(handshakeHash, data);
  };
  const mixKey = (ikm) => {
    const [nextChainingKey, key] = hkdfTwoKeys(chainingKey, ikm);
    chainingKey = nextChainingKey;
    cipher = cipherState(key, "handshake");
  };
  const encryptAndHash = (plaintext) => {
    const ciphertext = cipher.encrypt(handshakeHash, plaintext);
    mixHash(ciphertext);
    return ciphertext;
  };
  const decryptAndHash = (ciphertext) => {
    const plaintext = cipher.decrypt(handshakeHash, ciphertext);
    mixHash(ciphertext);
    return plaintext;
  };

  return {
    writeMessage1(payload = Buffer.alloc(0)) {
      mixHash(ephemeral.publicKey);
      return Buffer.concat([ephemeral.publicKey, encryptAndHash(payload)]);
    },

    readMessage2(message) {
      if (message.length < 32 + 48) {
        throw new Error(`noise message 2 too short (${message.length} bytes)`);
      }
      let offset = 0;
      const remoteEphemeral = message.subarray(offset, (offset += 32));
      mixHash(remoteEphemeral);
      mixKey(x25519Dh(ephemeral.privateKey, remoteEphemeral));

      const remoteStatic = decryptAndHash(message.subarray(offset, (offset += 48)));
      mixKey(x25519Dh(ephemeral.privateKey, remoteStatic));

      const rest = message.subarray(offset);
      const payload = rest.length ? decryptAndHash(rest) : Buffer.alloc(0);
      return { remoteEphemeral, remoteStatic, payload };
    },

    writeMessage3(remoteEphemeral, payload = Buffer.alloc(0)) {
      const parts = [encryptAndHash(staticKeys.publicKey)];
      mixKey(x25519Dh(staticKeys.privateKey, remoteEphemeral));
      parts.push(encryptAndHash(payload));
      const [sendKey, receiveKey] = hkdfTwoKeys(chainingKey, Buffer.alloc(0));
      return {
        message: Buffer.concat(parts),
        sendCipher: cipherState(sendKey, "transport-send"),
        receiveCipher: cipherState(receiveKey, "transport-receive"),
      };
    },
  };
}

// ── protobuf write helpers ──────────────────────────────────────────────────

function encodeVarint(value) {
  const bytes = [];
  let remaining = BigInt(value);
  if (remaining < 0n) remaining = BigInt.asUintN(64, remaining);
  while (remaining > 0x7fn) {
    bytes.push(Number((remaining & 0x7fn) | 0x80n));
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

const pbTag = (field, wireType) => encodeVarint((field << 3) | wireType);
const pbBytes = (field, buf) =>
  buf && buf.length ? Buffer.concat([pbTag(field, 2), encodeVarint(buf.length), Buffer.from(buf)]) : Buffer.alloc(0);
const pbString = (field, value) => pbBytes(field, Buffer.from(String(value), "utf8"));
const pbUint = (field, value) => Buffer.concat([pbTag(field, 0), encodeVarint(value)]);
const pbMessage = (field, message) => pbBytes(field, message);

// ── protobuf read helpers ───────────────────────────────────────────────────

function readVarint(buf, position) {
  let result = 0n;
  let shift = 0n;
  let cursor = position;
  while (cursor < buf.length) {
    const byte = buf[cursor];
    cursor += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, cursor];
    shift += 7n;
  }
  throw new Error("truncated varint");
}

function decodeFields(buf) {
  const fields = [];
  let position = 0;
  while (position < buf.length) {
    let key;
    [key, position] = readVarint(buf, position);
    const field = Number(key >> 3n);
    const wireType = Number(key & 7n);
    if (wireType === 0) {
      let value;
      [value, position] = readVarint(buf, position);
      fields.push({ field, value });
    } else if (wireType === 2) {
      let length;
      [length, position] = readVarint(buf, position);
      const end = position + Number(length);
      fields.push({ field, value: buf.subarray(position, end) });
      position = end;
    } else if (wireType === 5) {
      fields.push({ field, value: buf.readUInt32LE(position) });
      position += 4;
    } else if (wireType === 1) {
      fields.push({ field, value: buf.readBigUInt64LE(position) });
      position += 8;
    } else {
      throw new Error(`unsupported protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

const fieldValue = (fields, wanted) => fields.find((entry) => entry.field === wanted)?.value;

// ── muse.ai HTTP auth ───────────────────────────────────────────────────────

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

function museHeaders(cookieHeader, accessToken = null, userAgent = DEFAULT_USER_AGENT) {
  const headers = {
    "User-Agent": userAgent,
    Referer: "https://muse.ai/",
    Origin: "https://muse.ai",
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    Accept: "application/json",
    "Content-Type": "application/json",
    Cookie: cookieHeader,
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  return headers;
}

const GATEWAY_HTTP_TIMEOUT_MS = 20000;

function createGatewayTimeoutSignal(signal, timeoutMs = GATEWAY_HTTP_TIMEOUT_MS, pathLabel = "") {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(signal?.reason || new DOMException("Aborted", "AbortError"));
  };
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason || new DOMException("Aborted", "AbortError"));
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  let timer = null;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        timedOut = true;
        controller.abort(new Error(`muse gateway: request timed out (${pathLabel})`));
      }
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut && !signal?.aborted,
    cleanup: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener?.("abort", onParentAbort);
    },
  };
}

async function museFetch(
  path,
  { cookieHeader, accessToken = null, method = "GET", body, userAgent, signal, timeoutMs = GATEWAY_HTTP_TIMEOUT_MS } = {}
) {
  const reqSig = createGatewayTimeoutSignal(signal, timeoutMs, path);
  let response;
  try {
    response = await fetch(`https://muse.ai${path}`, {
      method,
      headers: museHeaders(cookieHeader, accessToken, userAgent),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: reqSig.signal,
    });
  } catch (err) {
    if (reqSig.wasTimedOut()) {
      throw new Error(`muse gateway: request timed out (${path})`);
    }
    throw err;
  } finally {
    reqSig.cleanup();
  }
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, ok: response.ok, text, json };
}

/**
 * Exchange a muse.ai cookie header for the short-lived Hatch gateway
 * credential triple needed to open the Noise WebSocket.
 */
export async function fetchHatchCredentials({ cookieHeader, userAgent, signal } = {}) {
  if (typeof cookieHeader !== "string" || !cookieHeader.trim()) {
    throw new Error("muse gateway: cookie header is required");
  }

  const session = await museFetch("/api/session", { cookieHeader, userAgent, signal });
  const vmId = session.json?.vm_id;
  if (!vmId) {
    const reason = session.json?.error?.message || `HTTP ${session.status}`;
    throw new Error(`muse gateway: session lookup failed (${reason})`);
  }

  const auth = await museFetch("/api/auth/check", {
    cookieHeader,
    userAgent,
    method: "POST",
    body: undefined,
    signal,
  });
  const accessToken = auth.json?.access_token;
  if (!accessToken) {
    const reason = auth.json?.error?.message || `HTTP ${auth.status}`;
    throw new Error(`muse gateway: auth/check failed (${reason})`);
  }

  const hatch = await museFetch("/api/hatch/token", {
    cookieHeader,
    accessToken,
    method: "POST",
    body: { vmAddress: `wss://${vmId}.metaaivm.com/`, vmName: vmId },
    signal,
  });
  const hatchToken = hatch.json?.token;
  if (!hatchToken) {
    const reason = hatch.json?.error?.message || `HTTP ${hatch.status}`;
    throw new Error(`muse gateway: hatch token failed (${reason})`);
  }

  return {
    vmId,
    accessToken,
    hatchToken,
    notaryToken: hatch.json?.notary_token || null,
  };
}

// ── gateway connection ──────────────────────────────────────────────────────

function buildNoiseUrl({ vmId, hatchToken, notaryToken }) {
  const params = [
    `vm_id=${encodeURIComponent(vmId)}`,
    `auth_token=${encodeURIComponent(hatchToken)}`,
  ];
  if (notaryToken) params.push(`notary_token=${encodeURIComponent(notaryToken)}`);
  params.push(`app_id=${encodeURIComponent(HATCH_APP_ID)}`);
  params.push(`app_version=${encodeURIComponent(HATCH_APP_VERSION)}`);
  params.push(`request_id=${encodeURIComponent(crypto.randomUUID())}`);
  return `${NOISE_WS_HOST}?${params.join("&")}`;
}

function encodeTransportFrame(streamId, service, verb, path, bodyObject) {
  const header = (key, value) => Buffer.concat([pbString(1, key), pbString(2, value)]);
  const body =
    bodyObject === undefined || bodyObject === null
      ? Buffer.alloc(0)
      : Buffer.from(JSON.stringify(bodyObject), "utf8");

  const applicationRequest = Buffer.concat([
    pbString(1, verb),
    pbString(2, path),
    pbMessage(3, header("x-request-id", crypto.randomUUID())),
    ...(body.length
      ? [pbMessage(3, header("content-type", "application/json")), pbBytes(4, body)]
      : []),
    pbUint(5, 1),
  ]);

  const serviceFrame = Buffer.concat([
    pbUint(1, streamId),
    pbMessage(2, applicationRequest),
  ]);

  const serviceRequest = Buffer.concat([
    pbUint(1, service),
    pbBytes(2, serviceFrame),
  ]);

  return Buffer.concat([
    pbUint(1, crypto.randomBytes(8).readBigInt64LE(0)),
    pbUint(2, 0),
    pbUint(3, 1),
    pbBytes(4, serviceRequest),
  ]);
}

/**
 * A single-use gateway command channel. Callers should close it as soon as the
 * batch of deletes is done: handshake + hatch token fetch is the expensive part,
 * and `ws` is not needed beyond the operation.
 */
export class MuseGatewayConnection {
  constructor({ ws, sendCipher, receiveCipher, vmId, WebSocketCtor }) {
    this.ws = ws;
    this.vmId = vmId;
    this.sendCipher = sendCipher;
    this.receiveCipher = receiveCipher;
    this.WebSocketCtor = WebSocketCtor;
    this.nextStreamId = 1;
    this.pending = new Map();
    this.closed = false;
    this.failure = null;

    ws.on("message", (raw) => this.handleFrame(raw));
    ws.on("close", () => this.failAllPending(new Error("muse gateway: socket closed")));
    ws.on("error", (error) => this.failAllPending(error));
  }

  handleFrame(raw) {
    if (this.failure) return;

    let envelope;
    try {
      envelope = this.receiveCipher.decrypt(Buffer.alloc(0), Buffer.from(raw));
    } catch (error) {
      this.failure = `muse gateway: frame decrypt failed (${error.message})`;
      this.failAllPending(new Error(this.failure));
      return;
    }

    let frame;
    try {
      frame = decodeFields(envelope);
    } catch (error) {
      this.failure = `muse gateway: frame decode failed (${error.message})`;
      this.failAllPending(new Error(this.failure));
      return;
    }

    const serviceResponsePayload = fieldValue(frame, 4);
    if (!serviceResponsePayload) return;

    const serviceResponse = decodeFields(serviceResponsePayload);
    // ServiceResponse { payload } -> ServiceFrame
    const serviceFramePayload = fieldValue(serviceResponse, 1);
    if (!serviceFramePayload) return;

    const serviceFrame = decodeFields(serviceFramePayload);
    const streamId = Number(fieldValue(serviceFrame, 1) ?? 0);
    const waiter = this.pending.get(streamId);
    if (!waiter) return;

    const reset = fieldValue(serviceFrame, 5);
    if (reset) {
      const resetFields = decodeFields(reset);
      this.pending.delete(streamId);
      waiter.reject(
        new Error(
          `muse gateway: stream reset (code=${fieldValue(resetFields, 1) ?? "?"} ` +
            `reason=${fieldValue(resetFields, 2)?.toString() ?? ""})`
        )
      );
      return;
    }

    const response = fieldValue(serviceFrame, 3);
    if (response) {
      const responseFields = decodeFields(response);
      waiter.status = Number(fieldValue(responseFields, 1) ?? 0);
      const chunk = fieldValue(responseFields, 3);
      if (chunk?.length) waiter.chunks.push(chunk);
      if (fieldValue(responseFields, 4) === 1n) {
        this.pending.delete(streamId);
        waiter.resolve({ status: waiter.status, body: Buffer.concat(waiter.chunks) });
      }
      return;
    }

    const bodyChunk = fieldValue(serviceFrame, 4);
    if (bodyChunk) {
      const chunkFields = decodeFields(bodyChunk);
      const data = fieldValue(chunkFields, 1);
      if (data?.length) waiter.chunks.push(data);
      if (fieldValue(chunkFields, 2) === 1n) {
        this.pending.delete(streamId);
        waiter.resolve({ status: waiter.status ?? 200, body: Buffer.concat(waiter.chunks) });
      }
    }
  }

  failAllPending(error) {
    for (const waiter of this.pending.values()) {
      waiter.reject(error);
    }
    this.pending.clear();
  }

  /**
   * Issue one gateway request. Rejects when the stream is reset, the socket
   * drops, or `timeoutMs` elapses.
   */
  request(verb, path, bodyObject, { timeoutMs = 30000 } = {}) {
    if (this.failure) return Promise.reject(new Error(this.failure));
    if (this.closed || this.ws.readyState !== 1) {
      return Promise.reject(new Error("muse gateway: socket is not open"));
    }

    const streamId = this.nextStreamId;
    this.nextStreamId += 1;

    const payload = encodeTransportFrame(streamId, SERVICE_DAEMON, verb, path, bodyObject);
    this.ws.send(this.sendCipher.encrypt(Buffer.alloc(0), payload));

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(streamId);
        reject(new Error(`muse gateway: timeout on ${verb} ${path}`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(streamId, {
        status: null,
        chunks: [],
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  async requestJson(verb, path, bodyObject, options) {
    const { status, body } = await this.request(verb, path, bodyObject, options);
    const text = body.toString("utf8");
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status, ok: status >= 200 && status < 300, text, json };
  }

  close() {
    this.closed = true;
    this.failAllPending(new Error("muse gateway: connection closed"));
    try {
      this.ws.close();
    } catch {
      /* ignore close errors */
    }
  }
}

/**
 * Open an authenticated gateway connection.
 *
 * @param {object} options
 * @param {string} options.cookieHeader  Raw `Cookie` header captured from muse.ai.
 * @param {Function} options.WebSocketCtor  WebSocket constructor (injected for testability).
 * @param {string} [options.userAgent]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<MuseGatewayConnection>}
 */
export async function openMuseGateway({ cookieHeader, WebSocketCtor, userAgent, signal } = {}) {
  if (typeof WebSocketCtor !== "function") {
    throw new Error("muse gateway: WebSocketCtor is required");
  }

  const credentials = await fetchHatchCredentials({ cookieHeader, userAgent, signal });
  const url = buildNoiseUrl(credentials);

  const ws = new WebSocketCtor(url, {
    headers: { "User-Agent": userAgent || DEFAULT_USER_AGENT, Origin: "https://muse.ai" },
    handshakeTimeout: 20000,
  });
  ws.binaryType = "nodebuffer";
  // Attach an error listener immediately: an unhandled 'error' event would
  // crash the host process before the handshake settles.
  const upgradeError = new Promise((_resolve, reject) => {
    ws.once("unexpected-response", (_request, response) => {
      reject(new Error(`muse gateway: WebSocket upgrade rejected (HTTP ${response.statusCode})`));
    });
    ws.once("error", (error) => reject(error));
  });
  upgradeError.catch(() => {});

  await Promise.race([
    new Promise((resolve) => ws.once("open", resolve)),
    upgradeError,
  ]);

  const handshake = createHandshake();
  ws.send(handshake.writeMessage1(Buffer.alloc(0)));

  const message2 = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("muse gateway: noise message 2 timeout")), 20000);
    timer.unref?.();
    ws.once("message", (raw) => {
      clearTimeout(timer);
      resolve(Buffer.from(raw));
    });
  });

  const { remoteEphemeral } = handshake.readMessage2(message2);
  const { message, sendCipher, receiveCipher } = handshake.writeMessage3(remoteEphemeral);
  ws.send(message);

  return new MuseGatewayConnection({
    ws,
    sendCipher,
    receiveCipher,
    vmId: credentials.vmId,
    WebSocketCtor,
  });
}

// ── high-level session operations ───────────────────────────────────────────

/**
 * List every conversation visible in the account sidebar.
 * Returns `{ ok, sessions }` with the raw entries the gateway sends.
 */
export async function listMuseSessions(connection) {
  const response = await connection.requestJson("GET", "/api/session/list");
  if (!(response.status >= 200 && response.status < 300)) {
    throw new Error(
      `muse gateway: session list failed (HTTP ${response.status} ${response.text.slice(0, 200)})`
    );
  }
  const sessions = response.json?.result?.sessions;
  return Array.isArray(sessions) ? sessions : [];
}

/**
 * Delete one conversation. The gateway rejects the call unless `method` mirrors
 * the path, so it is always sent alongside `session_id`.
 */
export async function deleteMuseSession(connection, sessionId) {
  const cleanId = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!cleanId) {
    return { ok: false, status: 400, permanent: true, error: "missing session id" };
  }

  try {
    const response = await connection.requestJson("POST", "/api/session/delete", {
      method: "/api/session/delete",
      session_id: cleanId,
    });

    const succeeded = response.status >= 200 && response.status < 300;
    if (succeeded) return { ok: true, status: response.status };

    // 404 means the thread is already gone on the server — treat as success so
    // the pending-delete entry drains instead of retrying forever.
    if (response.status === 404) {
      return { ok: true, status: 404, alreadyGone: true };
    }

    const permanent = response.status === 401 || response.status === 403;
    return {
      ok: false,
      status: response.status,
      permanent,
      error: response.json?.error?.message || response.text.slice(0, 200),
    };
  } catch (error) {
    return { ok: false, status: 0, permanent: false, error: error?.message || "delete failed" };
  }
}

export const MUSE_GATEWAY_DEFAULTS = {
  service: SERVICE_DAEMON,
  protocol: NOISE_PROTOCOL,
  wsHost: NOISE_WS_HOST,
};

// Protobuf wire codec and payload builders for Gemini Web's WebChannel `processSession` RPC.
// Ported from gpt4free `g4f/Provider/needs_auth/Gemini.py`.

import crypto from "node:crypto";

export const GEMINI_CLIENT_ID = "56fdd199312815e2";
export const MODEL_HEADER_BIN_KEY = "x-goog-ext-525001261-bin";
export const MODEL_HEADER_BIN_AUXILIARY = {
  "x-goog-ext-73010989-bin": "CAA=",
  "x-goog-ext-73010990-bin": "CAAQABgA",
};

// Paths inside a processSession reply frame:
//   [2,7,1,4,4,5,2,1]     answer text snapshot
//   [2,7,1,4,4,5,38,1,1]  thought / reasoning summary snapshot (Gemini 4+)
//   [2,7,1,4,4,2,1]       c_... conversation id
//   [2,7,1,4,4,2,2]       r_... response id
//   [2,7,1,4,4,5,1]       rc_... choice id
//   [2,7,1,4,4,40]        backend model id that actually answered
//   [2,7,1,4,4,43]        backend model display name that actually answered
//   [2,7,1,1]             varint completion flag (flips to 1 on final frame)
export const FRAME_TEXT_PATH = [2, 7, 1, 4, 4, 5, 2, 1];
export const FRAME_THOUGHT_PATH = [2, 7, 1, 4, 4, 5, 38, 1, 1];
export const FRAME_CID_PATH = [2, 7, 1, 4, 4, 2, 1];
export const FRAME_RID_PATH = [2, 7, 1, 4, 4, 2, 2];
export const FRAME_RCID_PATH = [2, 7, 1, 4, 4, 5, 1];
export const FRAME_ANSWERED_MODEL_ID_PATH = [2, 7, 1, 4, 4, 40];
export const FRAME_ANSWERED_MODEL_NAME_PATH = [2, 7, 1, 4, 4, 43];
export const FRAME_COMPLETE_PATH = [2, 7, 1, 1];

export function pbVarint(value) {
  let v = BigInt(value);
  if (v < 0n) {
    v = BigInt.asUintN(64, v);
  }
  const out = [];
  while (true) {
    const byte = Number(v & 0x7fn);
    v >>= 7n;
    out.push(v > 0n ? byte | 0x80 : byte);
    if (v === 0n) return Buffer.from(out);
  }
}

export function pbReadVarint(data, index = 0) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let result = 0n;
  let shift = 0n;
  let idx = index;
  while (true) {
    if (idx >= buf.length) {
      throw new RangeError("Unexpected end of buffer while reading varint");
    }
    const byte = buf[idx];
    idx += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      const num = result <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(result) : result;
      return [num, idx];
    }
    shift += 7n;
  }
}

export function pbString(field, textOrBytes) {
  const raw =
    typeof textOrBytes === "string"
      ? Buffer.from(textOrBytes, "utf8")
      : Buffer.isBuffer(textOrBytes)
        ? textOrBytes
        : Buffer.from(textOrBytes || []);
  return Buffer.concat([pbVarint((field << 3) | 2), pbVarint(raw.length), raw]);
}

export function pbInt(field, value) {
  return Buffer.concat([pbVarint(field << 3), pbVarint(value)]);
}

export function pbMessage(field, payload) {
  const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []);
  return Buffer.concat([pbVarint((field << 3) | 2), pbVarint(raw.length), raw]);
}

export function* pbFields(data) {
  if (!data) return;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let index = 0;
  while (index < buf.length) {
    let key;
    try {
      [key, index] = pbReadVarint(buf, index);
    } catch {
      return;
    }
    const numKey = Number(key);
    const field = numKey >> 3;
    const wire = numKey & 7;
    if (wire === 0) {
      let value;
      try {
        [value, index] = pbReadVarint(buf, index);
      } catch {
        return;
      }
      yield [field, wire, value];
    } else if (wire === 2) {
      let length;
      try {
        [length, index] = pbReadVarint(buf, index);
      } catch {
        return;
      }
      const len = Number(length);
      if (index + len > buf.length) {
        return;
      }
      yield [field, wire, buf.subarray(index, index + len)];
      index += len;
    } else if (wire === 5) {
      index += 4;
    } else if (wire === 1) {
      index += 8;
    } else {
      return;
    }
  }
}

export function pbWalk(data, path) {
  let current = data ? (Buffer.isBuffer(data) ? data : Buffer.from(data)) : null;
  for (const target of path) {
    if (!current) return null;
    let found = null;
    for (const [field, wire, value] of pbFields(current)) {
      if (field === target && wire === 2) {
        found = value;
        break;
      }
    }
    current = found;
  }
  return current;
}

export function pbWalkText(data, path) {
  const bytes = pbWalk(data, path);
  if (!bytes) return null;
  return bytes.toString("utf8");
}

export function pbIntAt(data, path) {
  if (!Array.isArray(path) || path.length === 0) return null;
  let current = data ? (Buffer.isBuffer(data) ? data : Buffer.from(data)) : null;
  for (const target of path.slice(0, -1)) {
    if (!current) return null;
    let found = null;
    for (const [field, wire, value] of pbFields(current)) {
      if (field === target && wire === 2) {
        found = value;
        break;
      }
    }
    current = found;
  }
  if (!current) return null;
  const lastTarget = path[path.length - 1];
  for (const [field, wire, value] of pbFields(current)) {
    if (field === lastTarget && wire === 0) {
      return Number(value);
    }
  }
  return null;
}

const EXT_MIME_MAP = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  xml: "application/xml",
  html: "text/html",
  js: "text/javascript",
  mjs: "text/javascript",
  ts: "text/plain",
  py: "text/x-python",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
};

export function inferMimeTypeFromName(name, fallback = "application/octet-stream") {
  const clean = String(name || "").trim().toLowerCase();
  const dotIdx = clean.lastIndexOf(".");
  if (dotIdx !== -1 && dotIdx < clean.length - 1) {
    const ext = clean.slice(dotIdx + 1);
    if (ext in EXT_MIME_MAP) return EXT_MIME_MAP[ext];
  }
  return fallback;
}

export function normalizeUploadEntry(entry, index = 1) {
  if (!entry) return null;
  if (Array.isArray(entry)) {
    const url = entry[0] ? String(entry[0]) : "";
    if (!url) return null;
    const name = entry[1] ? String(entry[1]) : `image_${index}.png`;
    const mimeType = entry[2]
      ? String(entry[2])
      : inferMimeTypeFromName(name, "image/png");
    const uuid = entry[3] ? String(entry[3]) : crypto.randomUUID();
    const kind = Number.isInteger(entry[4])
      ? entry[4]
      : mimeType.toLowerCase().startsWith("image/")
        ? 1
        : 3;
    return { url, name, mimeType, uuid, kind };
  }
  if (typeof entry === "object") {
    const url = entry.url ? String(entry.url) : "";
    if (!url) return null;
    const name = entry.name ? String(entry.name) : `attachment_${index}`;
    const mimeType = entry.mimeType
      ? String(entry.mimeType)
      : inferMimeTypeFromName(name, "application/octet-stream");
    const uuid = entry.uuid ? String(entry.uuid) : crypto.randomUUID();
    const kind = Number.isInteger(entry.kind)
      ? entry.kind
      : mimeType.toLowerCase().startsWith("image/")
        ? 1
        : 3;
    return { url, name, mimeType, uuid, kind };
  }
  return null;
}

/**
 * Encode a single uploaded attachment message matching Google Gemini Web's live
 * `v1/processSession` protobuf wire schema:
 *   f1: { f1: url, f2: kind (1=image, 3=file/pdf/audio/video), f4: mimeType, f5: uuid }
 *   f2: name
 *   f9: { f1: 0 }
 */
export function buildAttachmentMessage(entry, index = 1) {
  const normalized = normalizeUploadEntry(entry, index);
  if (!normalized) return null;
  const { url, name, mimeType, uuid, kind } = normalized;
  return Buffer.concat([
    pbMessage(
      1,
      Buffer.concat([
        pbString(1, url),
        pbInt(2, kind),
        pbString(4, mimeType),
        pbString(5, uuid),
      ])
    ),
    pbString(2, name),
    pbMessage(9, pbInt(1, 0)),
  ]);
}

/**
 * Build the `AID=0` setup payload.
 * When `mode` is an integer (or `undefined`, defaulting to `9`), field 80 (mode) sits strictly
 * between field 69 (or field 72 when `conversation.cid` is present) and field 81 (`thinkingLevelId`).
 * When `mode === null`, field 80 is omitted while field 81 is always kept.
 * When `temporary === true` and no `cid` is present, field 46 (`1`) sits between field 28 and 50.
 */
export function buildProcessSessionSetup({
  requestUuid,
  clientModelId = GEMINI_CLIENT_ID,
  mode = 9,
  thinkingLevelId = null,
  language = "en",
  expandedThinking = false,
  uploads = null,
  conversation = null,
  temporary = false,
} = {}) {
  const uuidStr = String(requestUuid || crypto.randomUUID()).toUpperCase();
  const resolvedClientModelId = String(clientModelId || GEMINI_CLIENT_ID);
  const includeMode = mode !== null;
  const resolvedMode = Number.isInteger(mode) ? mode : 9;
  const resolvedLevel = Number.isInteger(thinkingLevelId)
    ? thinkingLevelId
    : expandedThinking
      ? 2
      : 1;

  const rawCid = conversation
    ? conversation.cid ||
      conversation.conversation_id ||
      conversation.conversationId ||
      (Array.isArray(conversation) ? conversation[0] : null)
    : null;
  const cidStr =
    typeof rawCid === "string"
      ? rawCid.trim()
      : rawCid !== null && rawCid !== undefined
        ? String(rawCid).trim()
        : "";

  const normalizedUploads = Array.isArray(uploads)
    ? uploads.map((u, idx) => normalizeUploadEntry(u, idx + 1)).filter(Boolean)
    : [];

  const f1Parts = [pbInt(1, 0), pbInt(2, 0)];
  for (let i = 0; i < normalizedUploads.length; i += 1) {
    const attMsg = buildAttachmentMessage(normalizedUploads[i], i + 1);
    if (attMsg) {
      f1Parts.push(pbMessage(4, attMsg));
    }
  }
  f1Parts.push(pbInt(7, 0));

  const innerParts = [
    pbMessage(1, Buffer.concat(f1Parts)),
    pbMessage(2, pbString(1, language)),
    pbInt(8, 1),
    pbInt(11, 1),
    pbInt(12, 0),
    pbInt(19, 0),
    pbInt(28, 1),
  ];
  if (temporary === true && !cidStr) {
    innerParts.push(pbInt(46, 1));
  }
  innerParts.push(
    pbInt(50, 0),
    pbInt(54, 0),
    pbString(60, uuidStr),
    pbInt(68, 0),
    pbInt(69, 1)
  );
  if (cidStr) {
    innerParts.push(pbMessage(72, pbString(1, cidStr)));
  }
  if (includeMode) {
    innerParts.push(pbInt(80, resolvedMode));
  }
  innerParts.push(
    pbInt(81, resolvedLevel),
    pbInt(92, 1),
    pbInt(97, 1),
    pbInt(99, 1)
  );

  const inner = Buffer.concat(innerParts);

  return pbMessage(
    1,
    Buffer.concat([
      pbMessage(
        1,
        Buffer.concat([
          pbInt(1, 1),
          pbString(2, resolvedClientModelId),
          pbString(3, language),
          pbString(4, uuidStr),
        ])
      ),
      pbInt(2, 0),
      pbMessage(8, pbMessage(5, Buffer.concat([pbMessage(1, inner), pbInt(4, 1)]))),
    ])
  );
}

/**
 * Build the `AID=2` message payload (prompt + optional conversation IDs + optional multimodal uploads).
 */
export function buildProcessSessionMessage({
  prompt,
  conversation = null,
  uploads = null,
} = {}) {
  const parts = [pbInt(1, 1)];

  if (conversation) {
    const cid =
      conversation.cid ||
      conversation.conversation_id ||
      conversation.conversationId ||
      (Array.isArray(conversation) ? conversation[0] : null);
    const rid =
      conversation.rid ||
      conversation.response_id ||
      conversation.responseId ||
      (Array.isArray(conversation) ? conversation[1] : null);
    const rcid =
      conversation.rcid ||
      conversation.choice_id ||
      conversation.choiceId ||
      (Array.isArray(conversation) ? conversation[2] : null);
    if (cid && rid && rcid) {
      parts.push(
        pbMessage(
          2,
          Buffer.concat([
            pbString(1, String(cid)),
            pbString(2, String(rid)),
            pbString(3, String(rcid)),
          ])
        )
      );
    }
  }

  const normalizedUploads = Array.isArray(uploads)
    ? uploads.map((u, idx) => normalizeUploadEntry(u, idx + 1)).filter(Boolean)
    : [];

  const f9Parts = [pbString(1, String(prompt ?? ""))];
  if (normalizedUploads.length > 0) {
    const f3Children = normalizedUploads
      .map((upload, idx) => {
        const attMsg = buildAttachmentMessage(upload, idx + 1);
        return attMsg ? pbMessage(3, attMsg) : null;
      })
      .filter(Boolean);
    if (f3Children.length > 0) {
      f9Parts.push(pbMessage(3, Buffer.concat(f3Children)));
    }
  }
  parts.push(pbMessage(9, Buffer.concat(f9Parts)));

  return pbMessage(2, Buffer.concat(parts));
}

/**
 * Encode `x-goog-ext-525001261-bin` binary protobuf HTTP header matching Chrome's
 * `processSession` `$httpHeaders` & request headers:
 *   f1=1, f5=clientModelId, f7=language, f8=0, f9=[], f12|f13=capacity,
 *   f15=mode (if integer), f16=thinkingLevelId (1=Low,4=Medium,2=High),
 *   f17=requestUuid, f18={1: bl} (when `bl` is non-empty).
 */
export function buildModelExtensionBinHeader({
  clientModelId = GEMINI_CLIENT_ID,
  language = "en",
  capacity = 1,
  capacityField = 12,
  mode = null,
  thinkingLevelId = null,
  expandedThinking = false,
  requestUuid = "",
  bl = null,
} = {}) {
  const resolvedClientModelId = String(clientModelId || GEMINI_CLIENT_ID);
  const resolvedLanguage = String(language || "en");
  const resolvedCapacityField = capacityField === 13 ? 13 : 12;
  const resolvedCapacity = Number.isInteger(capacity) ? capacity : 1;
  const resolvedLevel = Number.isInteger(thinkingLevelId)
    ? thinkingLevelId
    : expandedThinking
      ? 2
      : 1;
  const uuidStr = String(requestUuid || crypto.randomUUID()).toUpperCase();

  const parts = [
    pbInt(1, 1),
    pbString(5, resolvedClientModelId),
    pbString(7, resolvedLanguage),
    pbInt(8, 0),
    pbMessage(9, Buffer.alloc(0)),
    pbInt(resolvedCapacityField, resolvedCapacity),
  ];
  if (mode !== null && mode !== undefined && Number.isInteger(mode)) {
    parts.push(pbInt(15, mode));
  }
  parts.push(pbInt(16, resolvedLevel), pbString(17, uuidStr));
  if (typeof bl === "string" && bl.trim()) {
    parts.push(pbMessage(18, pbString(1, bl.trim())));
  }

  return Buffer.concat(parts).toString("base64");
}

/**
 * Build the complete binary extension header map (`-525001261-bin`, `-73010989-bin`, `-73010990-bin`)
 * used by `runProcessSessionTurn` on `$httpHeaders` and WebChannel requests.
 */
export function buildModelExtensionBinHeaders(options = {}) {
  return {
    [MODEL_HEADER_BIN_KEY]: buildModelExtensionBinHeader(options),
    ...MODEL_HEADER_BIN_AUXILIARY,
  };
}

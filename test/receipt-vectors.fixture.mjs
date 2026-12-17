// receipt/1 conformance vectors — extracted from
//   C:\Users\tsoiy\AppData\Local\Temp\receipt-wave\conformance_VECTORS.md
// Extraction only: every literal below is as the document gives it. Nothing was invented.
//
// Document placeholders are kept VERBATIM and are NOT real values:
//   "…"                          — the queried/predecessor message id (V3, V4, V5, V20)
//   "<my most recent message to bob>" — V10 response message_id
//   "<the predecessor's id>"          — V12 response message_id
// V8 gives only headers {"X-Mesh-From":"carol"}, raw_body and body: the document shows no
// method, path, X-Mesh-Timestamp or X-Mesh-Signature for V8, so none are supplied here.
// The document gives no Bob public key; see TEST_KEY.bobPub.

export const TEST_KEY = {
  alice: {
    // RAW 32-byte Ed25519 keys, base64-encoded — not SPKI, not PKCS8; pad to 32 bytes.
    pub: '2OLmwieDPGcryOLbV9UmsptYZw9sFb5YX9uN4uWNL4A=',
    priv: 'Ytst1oyq4EQvCH9fHbHUmj5cV+MWB7SZsbOxiYR6CjM=',
  },
  // The document provides only this one PUB/PRIV pair (asker alice). No Bob key is given,
  // so `bobPub` is null rather than fabricated.
  bobPub: null,
  asker: 'alice',
  timestamp: '1765800000',
  timestamp_unix: 1765800000,
};

export const SIGNING_RULE = {
  key_format: 'raw 32-byte Ed25519 keys, base64 (not SPKI, not PKCS8; pad to 32 bytes; no ASN.1 envelope)',
  // {timestamp}\nPOST\n/mesh/receipt\n{asker}\n   +   <RAW BODY BYTES>
  signing_input_prefix_template: '{timestamp}\\nPOST\\n/mesh/receipt\\n{asker}\\n',
  signing_input_template: '{timestamp}\\nPOST\\n/mesh/receipt\\n{asker}\\n<RAW BODY BYTES>',
  newline: 'literal LF 0x0a',
  path_line: '/mesh/receipt',
  path_note: 'The path line is the literal /mesh/receipt — even for a path-prefixed peer (https://host/alice/mesh/receipt still signs /mesh/receipt).',
  body_encoding: 'COMPACT JSON, no spaces: json.dumps(body, separators=(",", ":")). Python json.dumps defaults (", " / ": ") will NOT verify.',
  default_headers: {
    'X-Mesh-From': 'alice',
    'X-Mesh-Timestamp': '1765800000',
    'X-Mesh-Signature': '<standard base64 Ed25519 over the signing input above>',
    'Content-Type': 'application/json',
  },
  body_only_signature: 'A body-only signature (no timestamp in the signed input) is NOT accepted; a receive-path fallback for it must not be reachable at /mesh/receipt.',
};

export const ANSWER_FIELD_RULES = {
  // §A6.4 field table — required / omitted per `answer`
  required_for_all_answers: ['answer', 'target_agent', 'receipt_write_failures', 'protocol'],
  message_id: {
    state: 'required',
    absent: 'echoed if the query carried one; null for latest',
    unknown: 'echoed if the query carried one; null for latest',
  },
  state_only_fields: ['state', 'session', 'sessions', 'ambiguous', 'at', 'age_s', 'reply'],
  state_only_by_answer: { state: 'required', absent: 'omitted', unknown: 'omitted' },
  notes: [
    'session is null at delivered and on a pre-session turn_aborted.',
    'sessions is [] when no session has claimed the message.',
    'ambiguous is true only when sessions has >= 2 entries.',
    'Every vector below follows this table exactly.',
  ],
};

export const VECTORS = {
  // ---------------------------------------------------------------- signed requests

  V1: {
    title: 'a completed turn (answer: "state")',
    request: {
      method: 'POST',
      path: '/mesh/receipt',
      headers: {
        'X-Mesh-From': 'alice',
        'X-Mesh-Timestamp': '1765800000',
        'X-Mesh-Signature': 't+ar2WlREYv0j9kotm0J7Sr8hFnZ/MCr7h5Nxz70qPZe4wj+3MqNvBC5hqWt/LOhez6teiKfU8wlvyGRBjpoDw==',
      },
      raw_body: '{"message_id":"11111111-1111-1111-1111-111111111111","target_agent":"bob"}',
      body: { message_id: '11111111-1111-1111-1111-111111111111', target_agent: 'bob' },
    },
    response: {
      status: 200,
      body: {
        message_id: '11111111-1111-1111-1111-111111111111',
        target_agent: 'bob',
        answer: 'state',
        state: 'turn_completed',
        session: 'sess-1',
        sessions: ['sess-1'],
        ambiguous: false,
        at: '2026-12-15T04:00:00.123+08:00',
        age_s: 42,
        reply: 'yes',
        receipt_write_failures: 0,
        protocol: 'receipt/1',
      },
    },
    assertions: [
      'answer=="state"',
      'state=="turn_completed"',
      'session is non-null',
      'sessions is a list',
      'ambiguous is false',
      'age_s >= 0',
    ],
  },

  V2: {
    title: 'queued, not yet started (answer: "state", session: null)',
    response: {
      status: 200,
      body: {
        message_id: '11111111-1111-1111-1111-111111111111',
        target_agent: 'bob',
        answer: 'state',
        state: 'delivered',
        session: null,
        sessions: [],
        ambiguous: false,
        at: '2026-12-15T04:00:00.123+08:00',
        age_s: 41,
        reply: 'no',
        receipt_write_failures: 0,
        protocol: 'receipt/1',
      },
    },
    assertions: ['state=="delivered"', 'session is null'],
  },

  V3: {
    title: 'a cancelled turn is turn_aborted, never turn_completed',
    response: {
      status: 200,
      body: {
        // literal document placeholder for the queried message id
        message_id: '…',
        target_agent: 'bob',
        answer: 'state',
        state: 'turn_aborted',
        session: 'sess-1',
        sessions: ['sess-1'],
        ambiguous: false,
        at: '2026-12-15T04:00:00.123+08:00',
        age_s: 12,
        reply: 'yes',
        receipt_write_failures: 0,
        protocol: 'receipt/1',
      },
    },
    assertions: [
      'the cancellation path yields state "turn_aborted" (never "turn_completed")',
      'a substrate that fails V3 fails the protocol',
    ],
  },

  V4: {
    title: 'no receipt (answer: "absent", per-message query echoes the id)',
    response: {
      status: 200,
      body: {
        // literal document placeholder for the queried message id (echoed in a real answer)
        message_id: '…',
        target_agent: 'bob',
        answer: 'absent',
        receipt_write_failures: 0,
        protocol: 'receipt/1',
      },
    },
    assertions: ['state, session, sessions, ambiguous, at, age_s and reply are absent'],
  },

  V4b: {
    title: 'latest with no prior message -> absent, message_id is null',
    response: {
      status: 200,
      body: {
        message_id: null,
        target_agent: 'bob',
        answer: 'absent',
        receipt_write_failures: 0,
        protocol: 'receipt/1',
      },
    },
    assertions: ['answer=="absent"', 'message_id is null for latest with no prior message'],
  },

  V5: {
    title: 'write failure made the record incomplete (answer: "unknown")',
    response: {
      status: 200,
      body: {
        // literal document placeholder for the queried message id
        message_id: '…',
        target_agent: 'bob',
        answer: 'unknown',
        receipt_write_failures: 3,
        protocol: 'receipt/1',
      },
    },
    assertions: [
      'receipt_write_failures > 0 and answer == "unknown" for any message not confirmed',
      'Confirmation is split by query type: a message_id query is confirmed iff the message\'s latest row has at > last_failure_at',
      'a latest query is confirmed iff the selected message\'s delivered row has at > last_failure_at (not its latest row)',
      'a row written AFTER the last failure is confirmed and reads normally',
    ],
  },

  V6: {
    title: 'endpoint absent: sender side unknown (not absent)',
    response: { status: 404 },
    assertions: [
      'POST /mesh/receipt -> 404',
      'sender maps 404, 429, 5xx and timeout -> unknown',
    ],
  },

  V7: {
    title: 'unsigned -> 401',
    request: {
      method: 'POST',
      path: '/mesh/receipt',
      headers: { 'X-Mesh-From': 'alice' },
    },
    response: { status: 401 },
    assertions: [
      'unsigned -> 401',
      'bad signature -> 401',
      'X-Mesh-Timestamp outside +/-300 s -> 401',
    ],
  },

  V7b: {
    title: 'body-only signature -> 401',
    response: { status: 401 },
    assertions: ['body-only signature -> 401'],
  },

  V7c: {
    title: 'swapped X-Mesh-From -> 401',
    response: { status: 401 },
    assertions: ['swapped X-Mesh-From -> 401'],
  },

  V7d: {
    title: 'stale timestamp -> 401',
    response: { status: 401 },
    assertions: ['stale timestamp -> 401'],
  },

  V8: {
    title: 'a non-sender asks -> 403',
    request: {
      // The document gives only these request fields for V8 (no method/path/signature).
      headers: { 'X-Mesh-From': 'carol' },
      raw_body: '{"message_id":"11111111-1111-1111-1111-111111111111","target_agent":"bob"}',
      body: { message_id: '11111111-1111-1111-1111-111111111111', target_agent: 'bob' },
    },
    response: { status: 403 },
    assertions: [
      'a non-sender asks -> 403',
      'entitlement is enforced against the receipt\'s sender, not "is a known peer"',
    ],
  },

  V9: {
    title: 'bad or unknown target_agent -> 400 (NOT 404)',
    response: { status: 400 },
    assertions: [
      'bad or unknown target_agent -> 400 (NOT 404)',
      'Why: a 404 is what the sender reads as "this peer has no endpoint" -> unknown',
    ],
  },

  V9b: {
    title: 'both message_id and latest -> 400',
    response: { status: 400 },
    assertions: ['both message_id and latest -> 400'],
  },

  V9c: {
    title: 'latest: false -> 400',
    response: { status: 400 },
    assertions: ['latest: false -> 400'],
  },

  V9d: {
    title: 'no-auth / dev receive mode -> 401 (a receipt is a disclosure)',
    response: { status: 401 },
    assertions: ['no-auth / dev receive mode -> 401 (a receipt is a disclosure)'],
  },

  V10: {
    title: 'latest (predecessor query)',
    request: {
      method: 'POST',
      path: '/mesh/receipt',
      headers: {
        'X-Mesh-From': 'alice',
        'X-Mesh-Timestamp': '1765800000',
        'X-Mesh-Signature': 'FLidXp/5x3ageQwli4kw6Zc90/zeXZEAx+2RT73x6U+xtqdIkMeZ6XTe+JtVUSv/1lxE/6rE6EtbebmSc+GoDg==',
      },
      raw_body: '{"latest":true,"target_agent":"bob"}',
      body: { latest: true, target_agent: 'bob' },
    },
    response: {
      status: 200,
      body: {
        // literal document placeholder for the selected message id
        message_id: '<my most recent message to bob>',
        target_agent: 'bob',
        answer: 'state',
        state: 'turn_started',
        session: 'sess-1',
        sessions: ['sess-1'],
        ambiguous: false,
        at: '2026-12-15T04:00:00.123+08:00',
        age_s: 41,
        reply: 'yes',
        receipt_write_failures: 0,
        protocol: 'receipt/1',
      },
    },
    assertions: [
      'answer=="state"',
      'state=="turn_started"',
      'latest = the most recent delivered row in APPEND ORDER, DSNs excluded',
      'an outbox retry of a reply=yes message is still eligible; a DSN never is',
    ],
  },

  V11: {
    title: 'two sessions on one message (all required fields present)',
    response: {
      status: 200,
      body: {
        message_id: '11111111-1111-1111-1111-111111111111',
        target_agent: 'bob',
        answer: 'state',
        state: 'turn_completed',
        session: 'sess-B',
        sessions: ['sess-A', 'sess-B'],
        ambiguous: true,
        at: '2026-12-15T04:00:00.123+08:00',
        age_s: 42,
        reply: 'yes',
        receipt_write_failures: 0,
        protocol: 'receipt/1',
      },
    },
    assertions: [
      'both sessions are listed',
      'ambiguous: true',
      'singular session is the last row\'s',
    ],
  },

  V12: {
    title: 'the BLOCK (reply=yes predecessor, unprocessed, recent)',
    response: {
      // The document shows this response object without an HTTP status field.
      error: 'predecessor_unprocessed',
      target_agent: 'bob',
      // literal document placeholder for the predecessor's message id
      message_id: '<the predecessor\'s id>',
      state: 'turn_started',
      session: 'sess-1',
      age_s: 41,
      retry_after_s: 859,
      nothing_sent: true,
      hint: 'her reply has not arrived — wait for it, or use another channel',
    },
    assertions: [
      'the error is named',
      'nothing_sent is true',
      'retry_after_s is positive',
      'no force/override parameter exists',
      'no open_threads lease / threads record was created',
    ],
  },

  V13: {
    title: 'reply=no unprocessed predecessor does NOT block',
    assertions: [
      'the send PROCEEDS — a non-urgent message is queued for the coalescing window by design',
      'This is the vector rev3 would have failed.',
    ],
  },

  V14: {
    title: 'reply=end never blocks — IN EITHER DIRECTION',
    assertions: [
      'a reply=end predecessor never blocks',
      'an OUTGOING reply=end terminator is never refused while a reply=yes predecessor is unprocessed (the E-BUSY case, which instructs closing a thread with reply=end)',
    ],
  },

  V15: {
    title: 'unknown passes',
    assertions: [
      'a predecessor query that times out / 404s / is unreadable -> the send PROCEEDS',
    ],
  },

  V16: {
    title: 'the block decays',
    assertions: [
      'age_s >= T (predecessor_block_max_age_s, default 900, min 60, total age from the delivered row) -> the send PROCEEDS',
    ],
  },

  V17: {
    title: '429 rate-limited',
    assertions: [
      'the receipt endpoint rate-limits by default (60 req/min per asker), charged after Ed25519 verification against the authenticated asker',
      'a 429 maps to unknown on the sender',
    ],
  },

  V18: {
    title: 'unrecognised protocol -> unknown',
    assertions: [
      'an answer whose protocol the sender does not recognise => unknown',
    ],
  },

  V19: {
    title: 'corrupt store -> unknown',
    assertions: [
      'a corrupt/torn JSONL line => unknown for any message whose state cannot be determined',
    ],
  },

  V20: {
    title: 'predecessor on an allowed send (§A7)',
    predecessor: {
      // literal document placeholder for the predecessor's message id
      message_id: '…',
      target_agent: 'bob',
      session: 'sess-1',
      state: 'turn_completed',
      age_s: 42,
      ambiguous: false,
    },
    assertions: [
      'On absent: message_id, session and age_s are null',
      'On unknown: the same, ambiguous: false',
      'Outbox-queued sends carry no predecessor',
    ],
  },
};

export const COMPLIANCE_STATEMENTS = {
  'C-1': 'answer state / absent / unknown in the §A6.4 field table',
  'C-2': 'unsigned → 401; non-sender → 403; bad target_agent → 400; no-auth → 401; body-only signature → 401; dual body → 400',
  'C-3': 'a cancelled or refused turn → turn_aborted, never turn_completed (or a named residual)',
  'C-4': 'a write failure is durable, reported, makes the answer unknown; a row after last_failure_at is confirmed',
  'C-5': 'coalescing, if present, fans out every message in a digest',
  'C-6': '404 → the sender sees unknown',
  'C-7': 'the block: refuses only a reply=yes predecessor; never blocks reply=no or reply=end in either direction; passes on unknown; passes past T; no bypass parameter',
  'C-8': 'latest is the most recent delivered row in append order, DSNs excluded',
};

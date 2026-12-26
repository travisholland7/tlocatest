
const CONFIG = {
  LOCATOR_INBOUND_DID: "+13079999030",
  VOICEMAIL_DID: "+13079999080",
  TARGET_NUMBER: "+13603932119",
  PROBE_CALLER_ID: "+13607331000",
  ATT_OFFLINE_DID: "+13079999817",
  ATT_BUSY_DID: "+13079999816",
  DEFAULT_ACCOUNT_SID: "fb2a10f4-7e17-4eb3-8316-8f014b5cd948",
  OUTBOUND_APP_SID: "3122263324054521353",
  UPSTREAM_BLOCK_THRESHOLD_MS: 400,
  PROBE_TIMEOUT_SEC: 6,
};

const API_HOST = "api." + "telnyx.com";
const TELNYX_V2_BASE = "https://" + API_HOST + "/v2";
const TELNYX_TEXML_BASE = "https://" + API_HOST + "/v2/texml/Accounts";
const DEFAULT_IVR_URL = "https://" + "smstoslack." + "travispda." + "workers.dev";

// =========================================================================
// DURABLE OBJECT: Strongly Consistent Locator & IVR State
// =========================================================================
export class LocatorStateDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/get") {
      const key = url.searchParams.get("key");
      if (!key) return new Response("Missing key", { status: 400 });
      const val = await this.state.storage.get(key);
      if (val === undefined) {
        return new Response(JSON.stringify({ found: false, value: null }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ found: true, value: val }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "POST" && url.pathname === "/put") {
      const { key, value, ttlSec } = await request.json();
      if (!key) return new Response("Missing key", { status: 400 });
      const record = {
        value,
        expiresAt: ttlSec ? Date.now() + ttlSec * 1000 : null,
      };
      await this.state.storage.put(key, record);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "POST" && url.pathname === "/delete") {
      const { key } = await request.json();
      if (key) await this.state.storage.delete(key);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "GET" && url.pathname === "/session") {
      const parentSid = url.searchParams.get("parentSid");
      if (!parentSid) return new Response("Missing parentSid", { status: 400 });
      const metaRec = await this.state.storage.get(`locator:${parentSid}:meta`);
      const resultRec = await this.state.storage.get(`locator:${parentSid}:result`);
      const doneRec = await this.state.storage.get(`locator:${parentSid}:done`);

      return new Response(
        JSON.stringify({
          parentSid,
          done: Boolean(doneRec?.value),
          meta: metaRec?.value || null,
          result: resultRec?.value || null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response("Not Found", { status: 404 });
  }
}

// =========================================================================
// DURABLE OBJECT CLIENT HELPERS
// =========================================================================
function getStateStub(env) {
  const id = env.LOCATOR_STATE.idFromName("global-locator-state");
  return env.LOCATOR_STATE.get(id);
}

async function doGet(env, key) {
  const stub = getStateStub(env);
  const res = await stub.fetch("https://do.internal/get?key=" + encodeURIComponent(key));
  if (!res.ok) return null;
  const data = await res.json();
  if (!data.found || !data.value) return null;
  if (data.value.expiresAt && Date.now() > data.value.expiresAt) {
    await doDelete(env, key);
    return null;
  }
  return data.value.value;
}

async function doPut(env, key, value, ttlSec = 300) {
  const stub = getStateStub(env);
  await stub.fetch("https://do.internal/put", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, value, ttlSec }),
  });
}

async function doDelete(env, key) {
  const stub = getStateStub(env);
  await stub.fetch("https://do.internal/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  });
}

// =========================================================================
// MAIN WORKER FETCH HANDLER
// =========================================================================
export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const baseUrl = `${url.protocol}//${url.host}`;

      if (url.pathname === "/speak-and-hangup") {
        const msg = url.searchParams.get("msg") || "Done.";
        return xmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>${escapeXml(msg)}</Say>
  <Hangup/>
</Response>`);
      }

      if (url.pathname === "/get-ivr-status") {
        const parentSid = url.searchParams.get("parentSid") || "";
        const entry = await doGet(env, `ivr_status:${parentSid}`);
        return new Response(JSON.stringify({ status: entry?.status || "pending" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.pathname === "/locator-state") {
        const parentSid = url.searchParams.get("parentSid") || "";
        if (!parentSid) {
          return new Response(JSON.stringify({ error: "parentSid required" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        const stub = getStateStub(env);
        return await stub.fetch("https://do.internal/session?parentSid=" + encodeURIComponent(parentSid));
      }

      if (request.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405 });
      }

      const rawBody = await request.text();
      const contentType = request.headers.get("content-type") || "";

      // =========================================================================
      // ROUTE 0C: Programmatic Silent Probe Trigger (/start-probe)
      // Called by external scripts: no Slack post, no TeXML <Say> execution
      // =========================================================================
      if (url.pathname === "/start-probe") {
        const data = rawBody ? JSON.parse(rawBody) : {};
        const parentSid = data.parentSid || `api_${crypto.randomUUID()}`;
        const targetNumber = data.targetNumber ? normalizeE164(data.targetNumber) : CONFIG.TARGET_NUMBER;
        const silent = data.silent !== undefined ? Boolean(data.silent) : true;

        const meta = {
          accountSid: data.accountSid || env.TELNYX_ACCOUNT_SID || CONFIG.DEFAULT_ACCOUNT_SID,
          callerId: data.callerId || "API_CALLER",
          targetNumber,
          silent,
          probeStartedAt: Date.now(),
          didRing: false,
          status: "probing",
        };

        await doPut(env, `locator:${parentSid}:meta`, meta, 300);
        await doPut(env, "locator:active_parent", { parentSid, createdAt: Date.now() }, 60);

        ctx.waitUntil(fireCallControlProbe(parentSid, CONFIG.PROBE_CALLER_ID, 1, baseUrl, env, targetNumber));

        return new Response(
          JSON.stringify({
            ok: true,
            parentSid,
            status: "probing",
            silent,
          }),
          { status: 202, headers: { "Content-Type": "application/json" } }
        );
      }

      // =========================================================================
      // ROUTE 0A: Register IVR Probe from smstoslack (/register-ivr-probe)
      // =========================================================================
      if (url.pathname === "/register-ivr-probe") {
        const data = JSON.parse(rawBody);
        const record = {
          parentSid: data.parentSid,
          baseUrl: data.baseUrl || DEFAULT_IVR_URL,
          accountSid: data.accountSid || CONFIG.DEFAULT_ACCOUNT_SID,
          callerId: data.callerId || CONFIG.LOCATOR_INBOUND_DID,
          silent: Boolean(data.silent),
          createdAt: Date.now(),
        };
        await doPut(env, `ivr_status:${data.parentSid}`, { status: "pending", updatedAt: Date.now() }, 300);
        await doPut(env, "ivr:active_parent", record, 60);
        return new Response("OK", { status: 200 });
      }

      // =========================================================================
      // ROUTE 0B: Instant Durable Object IVR Status Sync (/set-ivr-status)
      // =========================================================================
      if (url.pathname === "/set-ivr-status") {
        const { parentSid, status } = JSON.parse(rawBody);
        await doPut(env, `ivr_status:${parentSid}`, { status, updatedAt: Date.now() }, 300);
        return new Response("OK", { status: 200 });
      }

      // =========================================================================
      // ROUTE 2: Call Control v2 Probe Webhook (/probe-cc)
      // =========================================================================
      if (url.pathname === "/probe-cc" || contentType.includes("application/json")) {
        const eventObj = JSON.parse(rawBody);
        const eventType = eventObj.data?.event_type;
        const payload = eventObj.data?.payload || {};
        const eventCcId = payload.call_control_id;

        const stage = parseInt(url.searchParams.get("stage") || "1", 10);
        let parentSid = url.searchParams.get("parent_sid");
        if (!parentSid && eventCcId) {
          parentSid = await doGet(env, `probe_map:${eventCcId}`);
        }

        if (!parentSid) {
          return new Response("OK", { status: 200 });
        }

        const metaKey = `locator:${parentSid}:meta`;
        const meta = (await doGet(env, metaKey)) || {
          accountSid: CONFIG.DEFAULT_ACCOUNT_SID,
          callerId: "Unknown",
          targetNumber: CONFIG.TARGET_NUMBER,
          silent: false,
          probeStartedAt: Date.now(),
          didRing: false,
        };

        if (await doGet(env, `locator:${parentSid}:done`)) {
          return new Response("OK", { status: 200 });
        }

        if (eventType === "call.initiated") {
          if (stage === 1) meta.probeStartedAt = Date.now();
          meta.probeCcId = eventCcId;
          await doPut(env, metaKey, meta, 300);
          await doPut(env, `locator:${parentSid}:probe_id`, eventCcId, 300);
          return new Response("OK", { status: 200 });
        }

        if (eventType === "call.ringing") {
          meta.didRing = true;
          meta.probeCcId = eventCcId;
          meta.ringLatencyMs = Date.now() - (meta.probeStartedAt || Date.now());
          await doPut(env, metaKey, meta, 300);

          if (stage === 2) {
            await hangupCallControl(eventCcId, env);
            await new Promise((resolve) => setTimeout(resolve, 800));
            if (await doGet(env, `locator:${parentSid}:done`)) {
              return new Response("OK", { status: 200 });
            }
            return await finalizeProbe(
              parentSid,
              meta,
              baseUrl,
              "online",
              "Device is available.",
              "stage2_ring_cancel",
              "",
              `\n• ⚡ *Stage 2:* Unblocked probe rang at ${meta.ringLatencyMs}ms and canceled immediately (line idle).`,
              env,
              ctx
            );
          }

          return new Response("OK", { status: 200 });
        }

        if (eventType === "call.answered") {
          ctx.waitUntil(hangupCallControl(eventCcId, env));
          return new Response("OK", { status: 200 });
        }

        if (eventType === "call.hangup") {
          const hangupCause = payload.hangup_cause || "unknown";
          const rawSip = payload.sip_hangup_cause || "";

          if (stage === 2 || rawSip === "487") {
            return new Response("OK", { status: 200 });
          }

          const elapsedMs = Date.now() - meta.probeStartedAt;
          const carrierSipCode = rawSip && rawSip !== "unspecified" ? rawSip : "";

          if (carrierSipCode === "486" || hangupCause === "user_busy") {
            return await finalizeProbe(
              parentSid,
              meta,
              baseUrl,
              "busy",
              "The phone is busy.",
              hangupCause,
              carrierSipCode,
              "",
              env,
              ctx
            );
          }

          if (elapsedMs < CONFIG.UPSTREAM_BLOCK_THRESHOLD_MS) {
            return await finalizeProbe(
              parentSid,
              meta,
              baseUrl,
              "upstream_block",
              `The phone returned an upstream block${carrierSipCode ? `, SIP code ${carrierSipCode}` : ""}.`,
              hangupCause,
              carrierSipCode,
              `\n• ⚠️ *Warning:* Fast rejection (<${CONFIG.UPSTREAM_BLOCK_THRESHOLD_MS}ms).`,
              env,
              ctx
            );
          }

          if (meta.didRing) {
            return await finalizeProbe(
              parentSid,
              meta,
              baseUrl,
              "online",
              "Device is available.",
              hangupCause,
              carrierSipCode,
              "",
              env,
              ctx
            );
          }

          return await finalizeProbe(
            parentSid,
            meta,
            baseUrl,
            "offline",
            "The phone is offline.",
            hangupCause,
            carrierSipCode,
            "",
            env,
            ctx
          );
        }

        return new Response("OK", { status: 200 });
      }

      // =========================================================================
      // ROUTE 1: Inbound Call Entry via TeXML (/ OR /inbound)
      // =========================================================================
      if (url.pathname === "/" || url.pathname === "/inbound") {
        const params = new URLSearchParams(rawBody);
        const callStatus = params.get("CallStatus");

        if (callStatus === "completed" || callStatus === "canceled" || callStatus === "failed") {
          return xmlResponse('<?xml version="1.0" encoding="UTF-8"?><Response/>');
        }

        const callSid = params.get("CallSid");
        const fromNumber = normalizeE164(params.get("From") || "");
        const toNumber = normalizeE164(params.get("To") || "");
        const accountSid = params.get("AccountSid") || env.TELNYX_ACCOUNT_SID || CONFIG.DEFAULT_ACCOUNT_SID;
        const isSilentCall = url.searchParams.get("silent") === "1" || url.searchParams.get("silent") === "true";

        // ---------------------------------------------------------------------
        // CASE A: AT&T Conditional Forwarding DIDs (*62* Unreachable / *67* Busy)
        // ---------------------------------------------------------------------
        if (toNumber === CONFIG.ATT_OFFLINE_DID || toNumber === CONFIG.ATT_BUSY_DID) {
          const isProbeCaller =
            fromNumber === CONFIG.PROBE_CALLER_ID || fromNumber === CONFIG.LOCATOR_INBOUND_DID;

          if (!isProbeCaller) {
            return xmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial>${CONFIG.VOICEMAIL_DID}</Dial>
</Response>`);
          }

          const isOfflineTrigger = toNumber === CONFIG.ATT_OFFLINE_DID;

          const activeRecord = await doGet(env, "locator:active_parent");
          const activeParentSid =
            activeRecord && Date.now() - activeRecord.createdAt < 30000 ? activeRecord.parentSid : null;

          // -------------------------------------------------------------------
          // SUBCASE A1: Direct Travis Locator (+13079999030) or API initiated probe
          // -------------------------------------------------------------------
          if (activeParentSid) {
            if (fromNumber === CONFIG.PROBE_CALLER_ID) {
              const meta = (await doGet(env, `locator:${activeParentSid}:meta`)) || {
                accountSid,
                callerId: "Unknown",
                targetNumber: CONFIG.TARGET_NUMBER,
                silent: false,
                probeStartedAt: Date.now(),
                didRing: false,
              };

              const probeId = await doGet(env, `locator:${activeParentSid}:probe_id`);
              if (probeId) {
                ctx.waitUntil(hangupCallControl(probeId, env));
              }

              if (isOfflineTrigger) {
                await doDelete(env, "locator:active_parent");
                await finalizeProbe(
                  activeParentSid,
                  meta,
                  baseUrl,
                  "offline",
                  "The phone is offline.",
                  "att_cf_unreachable_62",
                  "",
                  `\n• 🔀 *AT&T Forward:* Intercepted on \`${toNumber}\` (*62* Unreachable).`,
                  env,
                  ctx
                );
              } else {
                ctx.waitUntil(
                  fireCallControlProbe(
                    activeParentSid,
                    CONFIG.LOCATOR_INBOUND_DID,
                    2,
                    baseUrl,
                    env,
                    meta.targetNumber || CONFIG.TARGET_NUMBER
                  )
                );
              }
            }

            if (fromNumber === CONFIG.LOCATOR_INBOUND_DID && !isOfflineTrigger) {
              if (await doGet(env, `locator:${activeParentSid}:done`)) {
                return xmlResponse('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
              }
              await doDelete(env, "locator:active_parent");

              const meta = (await doGet(env, `locator:${activeParentSid}:meta`)) || {
                accountSid,
                callerId: "Unknown",
                targetNumber: CONFIG.TARGET_NUMBER,
                silent: false,
                probeStartedAt: Date.now(),
                didRing: false,
              };

              const probeId = await doGet(env, `locator:${activeParentSid}:probe_id`);
              if (probeId) {
                ctx.waitUntil(hangupCallControl(probeId, env));
              }

              await finalizeProbe(
                activeParentSid,
                meta,
                baseUrl,
                "busy",
                "The phone is busy.",
                "att_cf_busy_67_stage2",
                "",
                `\n• 🔀 *Stage 2 AT&T Forward:* Unblocked probe hit \`${toNumber}\` (*67* active call in progress).`,
                env,
                ctx
              );
            }

            return xmlResponse('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
          }

          // -------------------------------------------------------------------
          // SUBCASE A2: Automated Attendant (smstoslack / +13079999978) Probe
          // -------------------------------------------------------------------
          const rawIvr = await doGet(env, "ivr:active_parent");
          const ivrRecord = rawIvr && Date.now() - rawIvr.createdAt < 30000 ? rawIvr : null;

          if (ivrRecord) {
            const {
              parentSid: ivrParentSid,
              baseUrl: ivrBaseUrl,
              accountSid: ivrAccountSid,
              callerId: ivrCallerId,
            } = ivrRecord;

            const ivrProbeId = await doGet(env, `ivr:${ivrParentSid}:probe_id`);
            if (ivrProbeId) {
              ctx.waitUntil(hangupCallControl(ivrProbeId, env));
            }

            if (fromNumber === CONFIG.PROBE_CALLER_ID) {
              if (isOfflineTrigger) {
                await doDelete(env, "ivr:active_parent");
                await notifyIvrStatus(
                  ivrParentSid,
                  "offline",
                  ivrCallerId,
                  ivrAccountSid,
                  ivrBaseUrl || DEFAULT_IVR_URL,
                  env
                );
              } else {
                ctx.waitUntil(fireIvrStage2Probe(ivrParentSid, ivrBaseUrl || DEFAULT_IVR_URL, env));
              }
            } else if (fromNumber === CONFIG.LOCATOR_INBOUND_DID && !isOfflineTrigger) {
              await doDelete(env, "ivr:active_parent");
              await notifyIvrStatus(
                ivrParentSid,
                "in-call",
                ivrCallerId,
                ivrAccountSid,
                ivrBaseUrl || DEFAULT_IVR_URL,
                env
              );
            }
          }

          return xmlResponse('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
        }

        // ---------------------------------------------------------------------
        // CASE B: Standard Locator Lookup Call (+13079999030)
        // ---------------------------------------------------------------------
        if (callSid) {
          const meta = {
            accountSid,
            callerId: fromNumber || "Unknown",
            targetNumber: CONFIG.TARGET_NUMBER,
            silent: isSilentCall,
            probeStartedAt: Date.now(),
            didRing: false,
            status: "probing",
          };
          await doPut(env, `locator:${callSid}:meta`, meta, 300);
          await doPut(env, "locator:active_parent", { parentSid: callSid, createdAt: Date.now() }, 60);

          ctx.waitUntil(fireCallControlProbe(callSid, CONFIG.PROBE_CALLER_ID, 1, baseUrl, env, CONFIG.TARGET_NUMBER));
        }

        if (isSilentCall) {
          return xmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Pause length="14"/>
  <Hangup/>
</Response>`);
        }

        return xmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Travis Locator. Looking.</Say>
  <Pause length="14"/>
  <Hangup/>
</Response>`);
      }

      return xmlResponse('<?xml version="1.0" encoding="UTF-8"?><Response/>');
    } catch (err) {
      if (env.SLACK_WEBHOOK_URL) {
        ctx.waitUntil(sendSlackAlert(env.SLACK_WEBHOOK_URL, `🚨 *Worker Exception:* \`${err.stack || err.message}\``));
      }
      return xmlResponse(`<?xml version="1.0" encoding="UTF-8"?><Response><Say>Worker error.</Say><Hangup/></Response>`);
    }
  },
};

function normalizeE164(num) {
  const digits = String(num).replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return String(num).trim();
}

async function notifyIvrStatus(ivrParentSid, status, callerId, accountSid, ivrBaseUrl, env) {
  await doPut(env, `ivr_status:${ivrParentSid}`, { status, updatedAt: Date.now() }, 300);

  const rawState = await doGet(env, `call:${ivrParentSid}`);
  const state = rawState || { accountSid, callerId, waitingForOption3: false, calledPartyStatus: status };
  state.calledPartyStatus = status;
  await doPut(env, `call:${ivrParentSid}`, state, 300);

  const isWaiting = state.waitingForOption3 || (await doGet(env, `ivr:waiting:${ivrParentSid}`));
  if (isWaiting && env.TELNYX_API_KEY) {
    const redirectUrl = `${ivrBaseUrl}/texml/route-now?status=${encodeURIComponent(status)}&caller=${encodeURIComponent(callerId)}`;
    await fetch(`${TELNYX_TEXML_BASE}/${accountSid}/Calls/${encodeURIComponent(ivrParentSid)}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.TELNYX_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ Url: redirectUrl, Method: "POST" }),
    });
  }
}

async function finalizeProbe(parentSid, meta, baseUrl, status, spokenLabel, callStatus, carrierSipCode, anomalyNote, env, ctx) {
  if (await doGet(env, `locator:${parentSid}:done`)) {
    return new Response("OK", { status: 200 });
  }
  await doPut(env, `locator:${parentSid}:done`, "1", 300);
  await doDelete(env, "locator:active_parent");

  const elapsedMs = Date.now() - (meta.probeStartedAt || Date.now());
  const targetNumber = meta.targetNumber || CONFIG.TARGET_NUMBER;

  const resultPayload = {
    status,
    spokenLabel,
    callStatus,
    carrierSipCode: carrierSipCode || null,
    elapsedMs,
    didRing: Boolean(meta.didRing),
    ringLatencyMs: meta.ringLatencyMs || null,
    targetNumber,
    callerId: meta.callerId,
    completedAt: Date.now(),
  };

  meta.status = status;
  await doPut(env, `locator:${parentSid}:meta`, meta, 300);
  await doPut(env, `locator:${parentSid}:result`, resultPayload, 300);

  if (meta.silent) {
    return new Response("OK", { status: 200 });
  }

  ctx.waitUntil(
    (async () => {
      const redirectUrl = `${baseUrl}/speak-and-hangup?msg=${encodeURIComponent(spokenLabel)}`;
      await fetch(
        `${TELNYX_TEXML_BASE}/${meta.accountSid}/Calls/${encodeURIComponent(parentSid)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.TELNYX_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            Url: redirectUrl,
            Method: "POST",
          }),
        }
      );
    })()
  );

  const emoji =
    status === "online"
      ? "🟢"
      : status === "rejected"
      ? "🟠"
      : status === "busy"
      ? "🟡"
      : status === "offline"
      ? "🔴"
      : "⚠️";

  const ringInfo = meta.didRing ? `Yes (${meta.ringLatencyMs}ms)` : "No";
  const slackMsg =
    `${emoji} *Travis Locator Result:* *${status.toUpperCase()}*\n` +
    `• *Target:* \`${targetNumber}\` (queried by \`${meta.callerId}\`)\n` +
    `• *Event:* \`${callStatus}\` | *Carrier SIP Code:* \`${carrierSipCode || "none"}\` | *Latency:* \`${elapsedMs}ms\` | *Rang:* \`${ringInfo}\`` +
    anomalyNote;

  ctx.waitUntil(sendSlackAlert(env.SLACK_WEBHOOK_URL, slackMsg));
  return new Response("OK", { status: 200 });
}

async function fireCallControlProbe(parentCallSid, fromCallerId, stage, baseUrl, env, targetNumber = CONFIG.TARGET_NUMBER) {
  if (!env.TELNYX_API_KEY) return;

  try {
    const response = await fetch(`${TELNYX_V2_BASE}/calls`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.TELNYX_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        connection_id: CONFIG.OUTBOUND_APP_SID,
        to: targetNumber,
        from: fromCallerId,
        timeout_secs: CONFIG.PROBE_TIMEOUT_SEC,
        send_ringing_webhook: true,
        webhook_url: `${baseUrl}/probe-cc?parent_sid=${encodeURIComponent(parentCallSid)}&stage=${stage}`,
        webhook_url_method: "POST",
      }),
    });

    if (response.ok) {
      const respJson = await response.json();
      const probeCcId = respJson.data?.call_control_id;
      if (probeCcId) {
        await doPut(env, `probe_map:${probeCcId}`, parentCallSid, 300);
      }
    } else {
      const errData = await response.text();
      await sendSlackAlert(
        env.SLACK_WEBHOOK_URL,
        `❌ *Travis Locator Stage-${stage} API Error (${response.status}):* \`${errData}\``
      );
    }
  } catch (err) {
    console.error("Failed to fire Call Control probe:", err);
  }
}

async function fireIvrStage2Probe(ivrParentSid, ivrBaseUrl, env) {
  if (!env.TELNYX_API_KEY) return;

  try {
    const response = await fetch(`${TELNYX_V2_BASE}/calls`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.TELNYX_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        connection_id: CONFIG.OUTBOUND_APP_SID,
        to: CONFIG.TARGET_NUMBER,
        from: CONFIG.LOCATOR_INBOUND_DID,
        timeout_secs: CONFIG.PROBE_TIMEOUT_SEC,
        send_ringing_webhook: true,
        webhook_url: `${ivrBaseUrl}/probe-cc?parent_sid=${encodeURIComponent(ivrParentSid)}&stage=2`,
        webhook_url_method: "POST",
      }),
    });

    if (response.ok) {
      const respJson = await response.json();
      const probeCcId = respJson.data?.call_control_id;
      if (probeCcId) {
        await doPut(env, `ivr_probe_map:${probeCcId}`, ivrParentSid, 300);
      }
    } else {
      const errData = await response.text();
      await sendSlackAlert(
        env.SLACK_WEBHOOK_URL,
        `❌ *IVR Stage-2 Probe API Error (${response.status}):* \`${errData}\``
      );
    }
  } catch (err) {
    console.error("Failed to fire IVR Stage-2 probe:", err);
  }
}

async function hangupCallControl(callControlId, env) {
  if (!callControlId || !env.TELNYX_API_KEY) return;
  try {
    return await fetch(`${TELNYX_V2_BASE}/calls/${encodeURIComponent(callControlId)}/actions/hangup`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.TELNYX_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
  } catch (err) {
    console.error("Failed to hang up Call Control leg:", err);
  }
}

function xmlResponse(xml) {
  return new Response(xml, {
    status: 200,
    headers: { "Content-Type": "text/xml; charset=utf-8" },
  });
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function sendSlackAlert(webhookUrl, text) {
  if (!webhookUrl) return;
  await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
}

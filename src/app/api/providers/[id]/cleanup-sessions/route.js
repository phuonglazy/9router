import { NextResponse } from "next/server";
import { getProviderConnections } from "@/models";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import {
  deleteGeminiConversation,
  getOrCreateAccountState,
} from "open-sse/executors/gemini-web/accountState.js";
import {
  collectTrackedConversationHandles,
  failPendingDelete,
  removeTrackedConversationCid,
} from "open-sse/executors/gemini-web/sessionStore.js";

// POST /api/providers/[id]/cleanup-sessions
export async function POST(request, { params }) {
  try {
    const { id } = await params;
    if (id !== "gemini-web") {
      return NextResponse.json(
        { error: "Session cleanup is only supported for gemini-web" },
        { status: 400 }
      );
    }

    const body = await request.json().catch(() => ({}));
    const connectionId =
      typeof body?.connectionId === "string" && body.connectionId.trim()
        ? body.connectionId.trim()
        : null;
    const mode = body?.mode === "all" ? "all" : "idle";

    const handles = collectTrackedConversationHandles({ mode, connectionId });
    if (handles.length === 0) {
      return NextResponse.json({
        ok: true,
        cleanedCount: 0,
        failedCount: 0,
        remainingTracked: collectTrackedConversationHandles({ mode: "all", connectionId }).length,
      });
    }

    const connections = await getProviderConnections({ provider: "gemini-web" });
    const connById = new Map(
      (Array.isArray(connections) ? connections : [])
        .filter((conn) => conn?.id)
        .map((conn) => [conn.id, conn])
    );

    let cleanedCount = 0;
    let failedCount = 0;

    for (let i = 0; i < handles.length; i += 1) {
      const handle = handles[i];
      if (i > 0) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }

      const conn = handle.connectionId ? connById.get(handle.connectionId) : null;
      if (!conn || !conn.apiKey) {
        failedCount += 1;
        failPendingDelete(handle.cid, { permanent: true });
        if (mode === "all") {
          removeTrackedConversationCid(handle.cid, handle.connectionId);
        }
        continue;
      }

      try {
        const proxyOptions = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
        const state = getOrCreateAccountState(conn.id, conn.apiKey);
        const res = await deleteGeminiConversation(state, handle.cid, {
          authUser: handle.authUser ?? conn.providerSpecificData?.authUser ?? null,
          proxyOptions,
          signal: request?.signal,
        });
        if (res?.ok) {
          cleanedCount += 1;
          removeTrackedConversationCid(handle.cid, handle.connectionId);
        } else {
          failedCount += 1;
          failPendingDelete(handle.cid, {
            permanent: res?.status === 401 || res?.status === 403,
          });
        }
      } catch (err) {
        failedCount += 1;
        failPendingDelete(handle.cid, {
          permanent: err?.status === 401 || err?.status === 403,
        });
      }
    }

    const remainingTracked = collectTrackedConversationHandles({
      mode: "all",
      connectionId,
    }).length;

    return NextResponse.json({
      ok: true,
      cleanedCount,
      failedCount,
      remainingTracked,
    });
  } catch (error) {
    console.log("Error cleaning gemini-web sessions:", error?.message || error);
    return NextResponse.json(
      { error: "Failed to clean up gemini-web sessions" },
      { status: 500 }
    );
  }
}

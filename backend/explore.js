"use strict";

const QUICK_MESSAGES = [
  "Hey! I'd love to get to know you. 👋",
  "Hi! How's your day going?",
  "You seem interesting. Want to connect?",
  "What's something that always makes you smile? 😊",
  "I'd love to learn about your culture.",
  "Hey! What do you enjoy doing in your free time?",
  "Hi! Always happy to make new friends.",
  "Your profile caught my attention. 😊",
  "Would you like to have a friendly chat?",
  "Hello! Sending positive vibes your way. ✨"
];

const USER_ID_RE = /^\d{1,20}$/;

function apiError(res, status, error, message) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error, message }));
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function telegramNotify(botToken, userId, text, requestId, miniAppUrl, buttonText = "Open MeetStrangers4u") {
  const url = new URL(miniAppUrl);
  if (requestId) url.searchParams.set("explore_request", String(requestId));
  url.searchParams.set("screen", "explore");
  const response = await fetch("https://api.telegram.org/bot" + botToken + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: userId,
      text,
      reply_markup: { inline_keyboard: [[{
        text: buttonText,
        web_app: { url: url.toString() }
      }]] }
    }),
    signal: AbortSignal.timeout(10000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    const err = new Error(result.description || "Telegram notification failed");
    err.code = "TELEGRAM_DELIVERY_FAILED";
    throw err;
  }
}


async function telegramSendChatRequest(botToken, userId, requestId) {
  const response = await fetch(
    "https://api.telegram.org/bot" + botToken + "/sendMessage",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: userId,
        text: "🤝 Someone wants to connect with you on MeetStrangers4u.\n\nThis request expires in 10 minutes.",
        reply_markup: {
          inline_keyboard: [[
            {
              text: "✅ Accept",
              callback_data: "explore_accept:" + requestId
            },
            {
              text: "❌ Decline",
              callback_data: "explore_decline:" + requestId
            }
          ]]
        }
      }),
      signal: AbortSignal.timeout(10000)
    }
  );

  const result = await response.json().catch(() => ({}));

  if (!response.ok || !result.ok) {
    throw new Error(result.description || "Chat request notification failed");
  }
}

async function serveApprovedPhoto(res, pool, botToken, userId) {
  const photo = await pool.query(
    `SELECT approved_photo, photo_content_type, approved_file_id
       FROM public.explore_profile_photos
      WHERE user_id=$1
        AND (approved_photo IS NOT NULL OR approved_file_id IS NOT NULL)`,
    [userId]
  );

  if (!photo.rowCount) {
    return apiError(res, 404, "PHOTO_NOT_FOUND", "Approved profile photo not found.");
  }

  const record = photo.rows[0];

  if (record.approved_photo) {
    const bytes = record.approved_photo;
    const contentType = record.photo_content_type || "image/jpeg";

    if (!contentType.startsWith("image/")) {
      return apiError(res, 415, "INVALID_PHOTO", "Invalid profile image.");
    }

    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(bytes.length),
      "Cache-Control": "private, max-age=300",
      "X-Content-Type-Options": "nosniff"
    });
    res.end(bytes);
    return;
  }

  const fileInfoResponse = await fetch(
    "https://api.telegram.org/bot" + botToken + "/getFile?file_id=" +
    encodeURIComponent(record.approved_file_id),
    { signal: AbortSignal.timeout(10000) }
  );

  const fileInfo = await fileInfoResponse.json().catch(() => ({}));

  if (!fileInfoResponse.ok || !fileInfo.ok || !fileInfo.result?.file_path) {
    return apiError(res, 502, "PHOTO_UNAVAILABLE", "Profile photo is temporarily unavailable.");
  }

  const imageResponse = await fetch(
    "https://api.telegram.org/file/bot" + botToken + "/" + fileInfo.result.file_path,
    { signal: AbortSignal.timeout(15000) }
  );

  if (!imageResponse.ok) {
    return apiError(res, 502, "PHOTO_UNAVAILABLE", "Profile photo is temporarily unavailable.");
  }

  const bytes = Buffer.from(await imageResponse.arrayBuffer());
  const contentType = imageResponse.headers.get("content-type") || "image/jpeg";

  if (!contentType.startsWith("image/")) {
    return apiError(res, 415, "INVALID_PHOTO", "Invalid profile image.");
  }

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(bytes.length),
    "Cache-Control": "private, max-age=300",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(bytes);
}

async function handleExploreRequest(ctx) {
  const { req, res, url, pool, validateTelegramInitData, readJsonBody, botToken, miniAppUrl } = ctx;
  if (!url.pathname.startsWith("/api/explore/")) return false;

  let user;
  try {
    user = validateTelegramInitData(req.headers["x-telegram-init-data"] || "");
  } catch (err) {
    apiError(res, err.statusCode || 401, "UNAUTHORIZED", "Please reopen the Mini App from Telegram.");
    return true;
  }

  const actorId = String(user.id);
  if (!USER_ID_RE.test(actorId)) {
    apiError(res, 401, "UNAUTHORIZED", "Invalid Telegram account.");
    return true;
  }

  try {
    const photoMatch = url.pathname.match(/^\/api\/explore\/photo\/(\d{1,20})$/);
    if (req.method === "GET" && photoMatch) {
      await serveApprovedPhoto(res, pool, botToken, photoMatch[1]);
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/explore/profiles") {
      const unseen = await pool.query(
        `SELECT u.user_id::text AS user_id,
                u.age, u.country,
                (SELECT COUNT(*)::int FROM public.explore_reactions r WHERE r.target_id=u.user_id AND r.reaction='like') AS like_count
           FROM public.users u
           JOIN public.explore_profile_photos p ON p.user_id=u.user_id AND p.approved_file_id IS NOT NULL
          WHERE u.user_id <> $1
            AND NOT EXISTS (SELECT 1 FROM public.explore_reactions seen
                             WHERE seen.actor_id=$1 AND seen.target_id=u.user_id)
          ORDER BY p.updated_at DESC, u.user_id
          LIMIT 30`,
        [actorId]
      );
      // Once every currently available profile has been seen, allow profiles to repeat.
      const result = unseen.rowCount ? unseen : await pool.query(
        `SELECT u.user_id::text AS user_id,
                u.age, u.country,
                (SELECT COUNT(*)::int FROM public.explore_reactions r WHERE r.target_id=u.user_id AND r.reaction='like') AS like_count
           FROM public.users u
           JOIN public.explore_profile_photos p ON p.user_id=u.user_id AND p.approved_file_id IS NOT NULL
          WHERE u.user_id <> $1
          ORDER BY p.updated_at DESC, u.user_id
          LIMIT 30`,
        [actorId]
      );
      sendJson(res, 200, {
        profiles: result.rows.map(row => ({
          ...row,
          photoUrl: "/api/explore/photo/" + row.user_id,
          likeCount: Number(row.like_count || 0)
        }))
      });
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/explore/summary") {
      const [likes, messages, balance, ownPhoto] = await Promise.all([
        pool.query("SELECT COUNT(*)::int AS count FROM public.explore_reactions WHERE target_id=$1 AND reaction='like'", [actorId]),
        pool.query("SELECT COUNT(*)::int AS count FROM public.explore_messages WHERE recipient_id=$1 AND read_at IS NULL", [actorId]),
        pool.query("SELECT coins FROM public.users WHERE user_id=$1 LIMIT 1", [actorId]),
        pool.query("SELECT 1 FROM public.explore_profile_photos WHERE user_id=$1 AND approved_file_id IS NOT NULL", [actorId])
      ]);
      if (!balance.rowCount) return apiError(res, 404, "USER_NOT_FOUND", "Open the Telegram bot first.");
      sendJson(res, 200, {
        likes: likes.rows[0].count,
        unreadMessages: messages.rows[0].count,
        coins: Number(balance.rows[0].coins || 0),
        hasProfilePhoto: Boolean(ownPhoto.rowCount)
      });
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/explore/inbox") {
      const result = await pool.query(
        "UPDATE public.explore_messages SET read_at=NOW() WHERE recipient_id=$1 AND read_at IS NULL RETURNING id,sender_id,message_text,created_at,read_at",
        [actorId]
      );
      const older = await pool.query(
        "SELECT id,sender_id,message_text,created_at,read_at FROM public.explore_messages WHERE recipient_id=$1 ORDER BY created_at DESC LIMIT 100",
        [actorId]
      );
      const merged = new Map([...older.rows, ...result.rows].map(row => [row.id, row]));
      sendJson(res, 200, { messages: [...merged.values()].sort((a,b) => new Date(b.created_at)-new Date(a.created_at)) });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/explore/reactions") {
      const body = await readJsonBody(req);
      const targetId = String(body.targetId || "").trim();
      const reaction = String(body.reaction || "");
      if (!USER_ID_RE.test(targetId) || targetId === actorId || !["like", "dislike", "skip"].includes(reaction)) {
        return apiError(res, 400, "INVALID_REACTION", "Choose a valid profile and action.");
      }
      const target = await pool.query(
        "SELECT 1 FROM public.users u JOIN public.explore_profile_photos p ON p.user_id=u.user_id AND p.approved_file_id IS NOT NULL WHERE u.user_id=$1",
        [targetId]
      );
      if (!target.rowCount) return apiError(res, 404, "USER_UNAVAILABLE", "This profile is no longer available.");
      await pool.query(
        "INSERT INTO public.explore_reactions (actor_id,target_id,reaction) VALUES ($1,$2,$3) ON CONFLICT (actor_id,target_id) DO UPDATE SET reaction=EXCLUDED.reaction, updated_at=NOW()",
        [actorId, targetId, reaction]
      );
      if (reaction === "like") {
        telegramNotify(
          botToken,
          targetId,
          "Someone liked your profile! ❤️\n\nCheck out who liked you on MeetStrangers4u.",
          null,
          miniAppUrl,
          "Explore"
        ).catch(err => console.error("Explore like notification:", err.message));
      }
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/explore/messages") {
      const body = await readJsonBody(req);
      const targetId = String(body.targetId || "").trim();
      const messageKey = Number(body.messageKey);
      if (!USER_ID_RE.test(targetId) || targetId === actorId ||
          !Number.isInteger(messageKey) || messageKey < 0 || messageKey >= QUICK_MESSAGES.length) {
        return apiError(res, 400, "INVALID_MESSAGE", "Choose one of the available messages.");
      }
      const target = await pool.query(
        "SELECT 1 FROM public.users u JOIN public.explore_profile_photos p ON p.user_id=u.user_id AND p.approved_file_id IS NOT NULL WHERE u.user_id=$1",
        [targetId]
      );
      if (!target.rowCount) return apiError(res, 404, "USER_UNAVAILABLE", "This profile is no longer available.");
      const messageText = QUICK_MESSAGES[messageKey];
      const inserted = await pool.query(
        "INSERT INTO public.explore_messages (sender_id,recipient_id,message_key,message_text) VALUES ($1,$2,$3,$4) RETURNING id, created_at",
        [actorId, targetId, messageKey, messageText]
      );
      telegramNotify(botToken, targetId, "💌 You received a new message on MeetStrangers4u:\n\n" + messageText, inserted.rows[0].id, miniAppUrl)
        .catch(err => console.error("Explore message notification:", err.message));
      sendJson(res, 200, { ok: true, message: { id: inserted.rows[0].id, text: messageText, createdAt: inserted.rows[0].created_at } });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/explore/chat-requests") {
      const body = await readJsonBody(req);
      const targetId = String(body.targetId || "").trim();
      if (!USER_ID_RE.test(targetId) || targetId === actorId) {
        return apiError(res, 400, "INVALID_TARGET", "Choose a valid profile.");
      }
      const db = await pool.connect();
      let request;
      try {
        await db.query("BEGIN");

        // Serialize Explore request creation with bot chat creation.
        const lockedUsers = [actorId, targetId].sort();
        for (const uid of lockedUsers) {
          await db.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
            [uid]
          );
        }

        // Do not allow requests when either user is already in an active chat.
        const activeChat = await db.query(
          `SELECT 1
           FROM public.chats
           WHERE end_time IS NULL
             AND (
               user1_id = ANY($1::text[])
               OR user2_id = ANY($1::text[])
             )
           LIMIT 1`,
          [lockedUsers]
        );
        if (activeChat.rowCount) {
          await db.query("ROLLBACK");
          return apiError(res, 409, "USER_BUSY", "You or this member is already in a chat.");
        }

        // Check personal blocks and report blocks in both directions.
        const blockCheck = await db.query(
          `SELECT
             EXISTS (
               SELECT 1
               FROM public.user_personal_blocks
               WHERE (blocker_id=$1 AND blocked_user_id=$2)
                  OR (blocker_id=$2 AND blocked_user_id=$1)
             )
             OR EXISTS (
               SELECT 1
               FROM public.report_blocks
               WHERE (user_id=$1 AND blocked_user_id=$2)
                  OR (user_id=$2 AND blocked_user_id=$1)
             ) AS is_blocked`,
          [actorId, targetId]
        );
        if (blockCheck.rows[0].is_blocked) {
          await db.query("ROLLBACK");
          return apiError(res, 409, "USER_UNAVAILABLE", "You cannot send a request to this member.");
        }

        const target = await db.query(
          "SELECT 1 FROM public.users u JOIN public.explore_profile_photos p ON p.user_id=u.user_id AND p.approved_file_id IS NOT NULL WHERE u.user_id=$1 FOR SHARE",
          [targetId]
        );
        if (!target.rowCount) {
          await db.query("ROLLBACK");
          return apiError(res, 404, "USER_UNAVAILABLE", "This profile is no longer available.");
        }
        const debit = await db.query(
          "UPDATE public.users SET coins=coins-50 WHERE user_id=$1 AND coins>=50 RETURNING coins",
          [actorId]
        );
        if (!debit.rowCount) {
          await db.query("ROLLBACK");
          return apiError(res, 409, "INSUFFICIENT_COINS", "You need 50 coins to send a chat request.");
        }
        const created = await db.query(
          "INSERT INTO public.explore_chat_requests (sender_id,recipient_id) VALUES ($1,$2) RETURNING id, expires_at",
          [actorId, targetId]
        );
        request = { id: created.rows[0].id, expiresAt: created.rows[0].expires_at, coins: Number(debit.rows[0].coins) };
        await db.query("COMMIT");
      } catch (err) {
        try { await db.query("ROLLBACK"); } catch (_) {}
        if (err.code === "23505") return apiError(res, 409, "REQUEST_PENDING", "You or this member already has a pending chat request.");
        throw err;
      } finally {
        db.release();
      }
      try {
        await telegramSendChatRequest(botToken, targetId, request.id);
      } catch (err) {
        console.error("Explore chat request notification:", err.message);

        const refund = await pool.connect();

        try {
          await refund.query("BEGIN");

          const failed = await refund.query(
            `UPDATE public.explore_chat_requests
             SET status='declined', responded_at=NOW()
             WHERE id=$1 AND status='pending'
             RETURNING sender_id`,
            [request.id]
          );

          if (failed.rowCount) {
            await refund.query(
              "UPDATE public.users SET coins=coins+50 WHERE user_id=$1",
              [failed.rows[0].sender_id]
            );
          }

          await refund.query("COMMIT");
        } catch (refundError) {
          await refund.query("ROLLBACK").catch(() => {});
          console.error("Explore notification refund failed:", refundError.message);
          throw refundError;
        } finally {
          refund.release();
        }

        return apiError(
          res,
          502,
          "NOTIFICATION_FAILED",
          "Telegram could not deliver your request. Any deducted coins have been refunded."
        );
      }
      sendJson(res, 200, { ok: true, request, coins: request.coins });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/explore/chat-requests/respond") {
      return apiError(
        res,
        410,
        "BOT_RESPONSE_REQUIRED",
        "Please respond using the Telegram bot notification."
      );
    }

    apiError(res, 404, "NOT_FOUND", "Explore endpoint not found.");
    return true;
  } catch (err) {
    console.error("Explore API:", err.message);
    const status = err.statusCode || 500;
    apiError(res, status, err.code || "SERVER_ERROR", status === 401 ? "Please reopen the Mini App from Telegram." : "Explore is temporarily unavailable.");
    return true;
  }
}

module.exports = { handleExploreRequest };

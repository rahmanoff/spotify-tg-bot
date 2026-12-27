export default {
  async scheduled(event, env, ctx) {
    if (event?.cron === '0 17 * * SUN') {
      await sendWeeklyDigest(env);
      return;
    }
    await processSpotifyLikes(env);
  },

  async fetch(request, env, ctx) {
    if (request.method === 'POST') {
      try {
        const update = await request.json();
        if (update.callback_query) {
          await handleCallbackQuery(env, update.callback_query);
        }
        return new Response('OK', { status: 200 });
      } catch (e) {
        console.error('[DEBUG] Fetch error:', e);
        return new Response('Error', { status: 500 });
      }
    }
    return new Response('Spotify TG Bot is running!', { status: 200 });
  },
};

async function processSpotifyLikes(env) {
  const lock = await env.KV.get('sync_lock');
  if (lock) {
    console.log('[DEBUG] Lock exists in KV. Exiting run.');
    return;
  }
  await env.KV.put('sync_lock', '1', { expirationTtl: 180 });

  try {
    const accessToken = await refreshSpotifyToken(env);

    const tracksRes = await spotifyFetch(
      'https://api.spotify.com/v1/me/tracks?limit=50',
      accessToken,
    );
    if (
      !tracksRes ||
      !tracksRes.items ||
      tracksRes.items.length === 0
    ) {
      console.log('[DEBUG] Spotify returned 0 tracks.');
      return;
    }

    let state = await env.KV.get('spotify_state', 'json');

    if (!state) {
      const latestTrackItem = tracksRes.items[0];
      state = {
        ts: latestTrackItem.added_at,
        ids: [latestTrackItem.track.id],
      };
      await env.KV.put('spotify_state', JSON.stringify(state));
      console.log(
        `[DEBUG] Initialized state to latest track "${latestTrackItem.track.name}". Ready for NEW likes.`,
      );
      return;
    }

    const items = tracksRes.items.reverse();

    let targetItem = items.find((item) => {
      return (
        item.added_at > state.ts ||
        (item.added_at === state.ts &&
          !state.ids.includes(item.track.id))
      );
    });

    let isThrowback = false;
    let nextThrowbackCount = null;

    if (!targetItem) {
      console.log(
        '[DEBUG] No new tracks found (compared to KV state TS). Fetching oldest throwback track.',
      );
      const throwback = await getOldestThrowbackItem(
        env,
        accessToken,
        tracksRes.total,
      );
      if (!throwback?.item) {
        console.log('[DEBUG] No throwback track available.');
        return;
      }
      targetItem = throwback.item;
      nextThrowbackCount = throwback.nextThrowbackCount;
      isThrowback = true;
    }

    const track = targetItem.track;
    const addedAt = targetItem.added_at;

    const trackName = track.name;
    const year = track.album?.release_date
      ? track.album.release_date.substring(0, 4)
      : 'невідомо';
    const albumName =
      track.album?.album_type === 'single'
        ? 'сінгл'
        : track.album?.name || 'невідомо';
    const trackCoverUrl = track.album?.images?.[0]?.url || null;

    const artistsObjects = track.artists || [];
    const artistsNames = artistsObjects.map((a) => a.name);

    console.log(
      `[DEBUG] Processing new track: "${trackName}" by ${artistsNames.join(', ')}`,
    );

    const llmData = await getLLMData(artistsNames, env.GEMINI_API_KEY);

    if (!llmData) {
      console.log(
        '[DEBUG] LLM data unavailable. Retrying on next cron run.',
      );
      await sendGeminiUnavailableMessage(env);
      return;
    }

    const trackDataKey = `track_data_${track.id}`;
    await env.KV.put(
      trackDataKey,
      JSON.stringify({
        artists: llmData,
        artistsObjects: artistsObjects,
        accessToken: accessToken,
      }),
      { expirationTtl: 86400 },
    );

    await sendMainTrackMessage(
      env,
      trackName,
      albumName,
      year,
      artistsNames,
      track.external_urls?.spotify,
      trackCoverUrl,
      track.id,
      isThrowback ? { throwbackAddedAt: addedAt } : {},
    );

    if (isThrowback) {
      await env.KV.put('throwback_count', String(nextThrowbackCount));
      console.log(
        `[DEBUG] Throwback track sent. Updated throwback_count to ${nextThrowbackCount}`,
      );
    } else {
      if (addedAt === state.ts) {
        state.ids.push(track.id);
      } else {
        state.ts = addedAt;
        state.ids = [track.id];
      }
      await env.KV.put('spotify_state', JSON.stringify(state));
      console.log(
        `[DEBUG] Successfully processed and updated KV state to TS: ${state.ts}`,
      );
    }
  } catch (error) {
    console.error('Error in processSpotifyLikes:', error);
  } finally {
    await env.KV.delete('sync_lock');
  }
}

async function getOldestThrowbackItem(env, accessToken, total) {
  if (!total || total <= 0) return null;

  const rawCount = await env.KV.get('throwback_count');
  const parsedCount = rawCount ? parseInt(rawCount, 10) : 0;
  const throwbackCount =
    Number.isFinite(parsedCount) && parsedCount >= 0 ? parsedCount : 0;
  const offset = Math.max(0, total - 1 - throwbackCount);

  const res = await spotifyFetch(
    `https://api.spotify.com/v1/me/tracks?limit=1&offset=${offset}`,
    accessToken,
  );
  const item = res?.items?.[0] || null;
  if (!item) return null;

  const nextThrowbackCount = throwbackCount + 1 >= total ? 0 : throwbackCount + 1;
  return { item, nextThrowbackCount };
}

async function refreshSpotifyToken(env) {
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: env.SPOTIFY_REFRESH_TOKEN,
  });
  const authHeader = btoa(
    `${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`,
  );

  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${authHeader}`,
    },
    body: params.toString(),
  });
  const data = await res.json();
  if (!res.ok)
    throw new Error(
      `Failed to refresh Spotify token: ${JSON.stringify(data)}`,
    );
  return data.access_token;
}

async function spotifyFetch(url, token, options = {}) {
  options.headers = {
    ...options.headers,
    Authorization: `Bearer ${token}`,
  };
  const res = await fetch(url, options);

  if (res.status === 429) {
    const retryAfter = parseInt(
      res.headers.get('retry-after') || '5',
      10,
    );
    if (retryAfter > 10) {
      throw new Error(
        `Rate limit too long (${retryAfter}s). Exiting run.`,
      );
    }
    await new Promise((r) => setTimeout(r, retryAfter * 1000));
    return fetch(url, options).then((r) => r.json());
  }

  if (!res.ok) {
    if (res.status === 201 || res.status === 200) return {};
    throw new Error(`Spotify API Error: ${res.status} on ${url}`);
  }
  return await res.json();
}

async function getArtistData(artistId, token) {
  try {
    return await spotifyFetch(
      `https://api.spotify.com/v1/artists/${artistId}`,
      token,
    );
  } catch (e) {
    console.error('[DEBUG] Failed to fetch artist data:', e);
    return null;
  }
}

async function getArtistsBatch(artistIds, token) {
  const uniqueIds = [...new Set(artistIds.filter(Boolean))].slice(0, 50);
  if (uniqueIds.length === 0) return [];
  try {
    const data = await spotifyFetch(
      `https://api.spotify.com/v1/artists?ids=${uniqueIds.join(',')}`,
      token,
    );
    return data?.artists || [];
  } catch (e) {
    console.error('[DEBUG] Failed to fetch batch artist data:', e);
    return [];
  }
}

const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
];

async function callGeminiJson(prompt, apiKey) {
  if (!apiKey) {
    console.error('[DEBUG] GEMINI_API_KEY is missing!');
    return null;
  }

  const maxAttemptsPerModel = 2;

  for (const model of GEMINI_MODELS) {
    for (let attempt = 1; attempt <= maxAttemptsPerModel; attempt++) {
      try {
        console.log(
          `[DEBUG] Calling Gemini API (${model}), attempt ${attempt}/${maxAttemptsPerModel}`,
        );

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 25000);

        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: {
                response_mime_type: 'application/json',
              },
            }),
            signal: controller.signal,
          },
        );
        clearTimeout(timeoutId);

        const textData = await res.text();
        let data;
        try {
          data = JSON.parse(textData);
        } catch (parseErr) {
          throw new Error(
            `Non-JSON response received: ${textData.substring(0, 100)}`,
          );
        }

        if (res.ok) {
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text) {
            console.log(
              `[DEBUG] Gemini call successful (${model}) on attempt ${attempt}!`,
            );
            return JSON.parse(text);
          }
        } else {
          console.error(
            `[DEBUG] Gemini Error (${model}, Attempt ${attempt}):`,
            JSON.stringify(data),
          );
          if (res.status === 400 || res.status === 404) {
            break;
          }
          if (
            (res.status === 503 || res.status === 429) &&
            attempt < maxAttemptsPerModel
          ) {
            await new Promise((r) => setTimeout(r, 2000 * attempt));
          }
        }
      } catch (e) {
        console.error(
          `[DEBUG] Gemini Exception (${model}, Attempt ${attempt}):`,
          e.message || e,
        );
      }
    }
  }

  return null;
}

async function getLLMData(artistsNames, apiKey) {
  const prompt = `Проаналізуй музичних артистів: ${artistsNames.join(', ')}.
Для кожного надай:
1. Повна біографія (стиль, історія, чим відомі - 1-2 абзаци).
2. Найпопулярніший трек.
3. Найпопулярний альбом.

Дай відповідь СУВОРО у форматі JSON:
{
  "artists_info": [
    {
      "name": "Ім'я",
      "bio": "опис...",
      "top_track": "Трек",
      "top_album": "Альбом"
    }
  ]
}`;

  const parsed = await callGeminiJson(prompt, apiKey);
  return parsed?.artists_info || null;
}

async function getTrackStoryData(
  trackName,
  artistsNames,
  albumName,
  year,
  apiKey,
) {
  const prompt = `Розкажи історію створення та контекст музичного треку "${trackName}" від ${artistsNames.join(', ')} (альбом: ${albumName}, рік: ${year}).
Якщо про конкретний трек мало публічних фактів, поясни контекст альбому, звучання, жанру та стилю релізу, не вигадуючи неіснуючих фактів.

Дай відповідь українською мовою СУВОРО у форматі JSON:
{
  "meaning": "Про що трек, настрій або тема (2-3 речення).",
  "context": "Історія створення, запису, альбому або цікаві факти (1-2 абзаци).",
  "highlights": "Один цікавий факт про продакшн, колаборацію або реліз (1 речення)."
}`;

  const parsed = await callGeminiJson(prompt, apiKey);
  if (!parsed?.meaning || !parsed?.context) return null;
  return parsed;
}

async function getWeeklyDigestSummary(trackLines, topGenres, apiKey) {
  const prompt = `Ось список музичних треків, які користувач додав до улюблених за останній тиждень:
${trackLines.join('\n')}

Найчастіші жанри: ${topGenres.length ? topGenres.join(', ') : 'різноманітні'}.

Склади короткий підсумок тижня українською мовою СУВОРО у форматі JSON:
{
  "vibe": "Загальний настрій та музичний вайб тижня (1-2 речення).",
  "highlight": "Коротка нотатка про найцікавіший трек або поєднання стилів цього тижня (1 речення)."
}`;

  const parsed = await callGeminiJson(prompt, apiKey);
  if (!parsed?.vibe) return null;
  return parsed;
}

async function sendWeeklyDigest(env) {
  const todayKey = `weekly_digest_${new Date().toISOString().slice(0, 10)}`;
  const alreadySent = await env.KV.get(todayKey);
  if (alreadySent) {
    console.log(`[DEBUG] Weekly digest already sent for ${todayKey}.`);
    return;
  }

  try {
    const accessToken = await refreshSpotifyToken(env);
    const tracksRes = await spotifyFetch(
      'https://api.spotify.com/v1/me/tracks?limit=50',
      accessToken,
    );

    const cutoffMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const weeklyItems = (tracksRes?.items || []).filter(
      (item) => new Date(item.added_at).getTime() >= cutoffMs,
    );

    if (weeklyItems.length === 0) {
      console.log('[DEBUG] No liked tracks in the last 7 days. Skipping weekly digest.');
      return;
    }

    const artistIds = weeklyItems.flatMap((item) =>
      (item.track?.artists || []).map((a) => a.id),
    );
    const artistsData = await getArtistsBatch(artistIds, accessToken);

    const genreCounts = new Map();
    for (const artist of artistsData) {
      for (const genre of artist?.genres || []) {
        genreCounts.set(genre, (genreCounts.get(genre) || 0) + 1);
      }
    }
    const topGenres = [...genreCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([genre]) => genre);

    const trackLines = weeklyItems.map((item) => {
      const t = item.track;
      const artists = (t?.artists || []).map((a) => a.name).join(', ');
      return `${artists} — ${t?.name}`;
    });

    const summary = await getWeeklyDigestSummary(
      trackLines,
      topGenres,
      env.GEMINI_API_KEY,
    );

    const maxDisplayed = 15;
    const listLines = weeklyItems.slice(0, maxDisplayed).map((item, idx) => {
      const t = item.track;
      const artists = (t?.artists || [])
        .map((a) => escapeHtml(a.name))
        .join(', ');
      const title = escapeHtml(t?.name || '');
      const url = t?.external_urls?.spotify || '#';
      return `${idx + 1}. <a href="${url}">${artists} — ${title}</a>`;
    });
    if (weeklyItems.length > maxDisplayed) {
      listLines.push(
        `<i>…та ще ${weeklyItems.length - maxDisplayed} треків</i>`,
      );
    }

    const parts = [
      '<b>📊 Тижневий музичний дайджест</b>',
      `<i>За останні 7 днів додано треків: ${weeklyItems.length}</i>`,
    ];

    if (summary?.vibe) {
      parts.push('', `<b>🎧 Настрій тижня:</b>\n${escapeHtml(summary.vibe)}`);
    }
    if (topGenres.length > 0) {
      parts.push(
        '',
        `<b>🏷 Топ жанри:</b> ${escapeHtml(topGenres.join(', '))}`,
      );
    }
    parts.push('', '<b>🎵 Треки тижня:</b>', ...listLines);
    if (summary?.highlight) {
      parts.push('', `💡 <i>${escapeHtml(summary.highlight)}</i>`);
    }

    await sendTelegramText(env, env.TG_CHAT_ID, parts.join('\n'));
    await env.KV.put(todayKey, '1', { expirationTtl: 8 * 86400 });
    console.log(`[DEBUG] Weekly digest sent for ${todayKey}!`);
  } catch (error) {
    console.error('[DEBUG] Error in sendWeeklyDigest:', error);
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const JOKES_OF_THE_DAY = [
  'Чому гітаристи завжди спокійні? Бо вміють тримати себе в струнах.',
  '— Ти слухаєш класичну музику?\n— Тільки коли чекаю на оператора в банку.',
  'Джаз — це коли ти граєш неправильну ноту, але повторюєш її тричі, щоб усі подумали, що так і задумано.',
  'Барабанщик — найкращий друг музиканта. Особливо коли не забуває рахувати до чотирьох.',
  '— Який у тебе улюблений музичний інструмент?\n— Холодильник о 2-й ночі.',
  'Програміст заходить у магазин музичних інструментів і питає: «А у вас є синтезатор з підтримкою Ctrl+Z?»',
  'Справжній меломан — це той, хто чує улюблену пісню в шумі пральної машини й починає підспівувати.',
  '— Чому ти додав цю пісню в «Улюблені»?\n— Бо вона триває рівно стільки, скільки заварюється кава.',
  'Урок сольфеджіо: єдине місце, де фальшивити можна лише з розумним виглядом.',
  'Коли ШІ бере вихідний, навіть плейлист вирішує послухати тишу.',
  'Басист прийшов на репетицію вчасно — але переплутав день тижня.',
  '— Скільки музикантів потрібно, щоб замінити лампочку?\n— Один, але ще п’ятеро скажуть, що зробили б це з кращим звучанням.',
  'Найкращий звук у світі — це коли у навушниках нарешті збігається настрій і погода за вікном.',
  'Алгоритм рекомендацій: «Бачу, ти послухав один трек. Ось тобі 40 годин того самого».',
  'Музика лікує душу, а випадковий жарт рятує вечір, коли сервери впали.',
];

async function sendGeminiUnavailableMessage(env) {
  const joke =
    JOKES_OF_THE_DAY[Math.floor(Math.random() * JOKES_OF_THE_DAY.length)];

  const text = [
    '<b>⚠️ Gemini API сьогодні недоступний</b>',
    'Після 3 спроб не вдалося отримати опис артистів. Трек не втрачено — спробую ще раз наступного разу.',
    '',
    `<b>🎭 Жарт дня:</b>\n${escapeHtml(joke)}`,
  ].join('\n');

  const res = await fetch(
    `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: env.TG_CHAT_ID,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    },
  );

  const tgData = await res.json();
  if (!res.ok || !tgData.ok) {
    console.error(
      '[DEBUG] Telegram Unavailable Message Error:',
      JSON.stringify(tgData),
    );
  } else {
    console.log('[DEBUG] Gemini unavailable joke message sent successfully!');
  }
}

async function sendMainTrackMessage(
  env,
  trackName,
  albumName,
  year,
  artistsNames,
  spotifyUrl,
  coverUrl,
  trackId,
  options = {},
) {
  const artistsList = artistsNames
    .map((name) => escapeHtml(name))
    .join(', ');

  const lines = [];
  if (options.throwbackAddedAt) {
    lines.push('<b>🕰 З архіву улюблених</b>', '');
  }
  lines.push(
    `<b>🎵 <a href="${spotifyUrl}">${artistsList} — ${escapeHtml(trackName)}</a></b>`,
    '',
    `<b>Артисти:</b> ${artistsList}`,
    `<b>Альбом:</b> ${escapeHtml(albumName)}`,
    `<b>Рік:</b> ${escapeHtml(year)}`,
  );
  if (options.throwbackAddedAt) {
    lines.push(`<b>Додано:</b> ${escapeHtml(options.throwbackAddedAt.slice(0, 10))}`);
  }
  const text = lines.join('\n');

  const inlineKeyboard = {
    inline_keyboard: [
      [
        {
          text: '📖 Детальніше про артистів',
          callback_data: `details_${trackId}`,
        },
      ],
      [
        {
          text: '📜 Історія треку',
          callback_data: `story_${trackId}`,
        },
      ],
    ],
  };

  const endpoint = coverUrl ? 'sendPhoto' : 'sendMessage';
  const payload = {
    chat_id: env.TG_CHAT_ID,
    parse_mode: 'HTML',
    reply_markup: inlineKeyboard,
  };

  if (coverUrl) {
    payload.photo = coverUrl;
    payload.caption = text;
  } else {
    payload.text = text;
    payload.disable_web_page_preview = true;
  }

  const res = await fetch(
    `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${endpoint}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );

  const tgData = await res.json();
  if (!res.ok || !tgData.ok) {
    console.error(
      '[DEBUG] Telegram Main Track Message Error:',
      JSON.stringify(tgData),
    );
  } else {
    console.log('[DEBUG] Main track message sent successfully!');
  }
}

async function sendTelegramText(env, chatId, text) {
  await fetch(
    `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    },
  );
}

async function handleTrackStoryCallback(env, chatId, trackId) {
  const storyCacheKey = `track_story_${trackId}`;
  const cachedStr = await env.KV.get(storyCacheKey);

  let payload;
  if (cachedStr) {
    payload = JSON.parse(cachedStr);
  } else {
    const accessToken = await refreshSpotifyToken(env);
    const track = await spotifyFetch(
      `https://api.spotify.com/v1/tracks/${trackId}`,
      accessToken,
    );
    const trackName = track?.name;
    const artistsNames = (track?.artists || []).map((a) => a.name);
    const albumName =
      track?.album?.album_type === 'single'
        ? 'сінгл'
        : track?.album?.name || 'невідомо';
    const year = track?.album?.release_date
      ? track.album.release_date.substring(0, 4)
      : 'невідомо';
    const spotifyUrl = track?.external_urls?.spotify || '#';

    const story =
      trackName && artistsNames.length > 0
        ? await getTrackStoryData(
            trackName,
            artistsNames,
            albumName,
            year,
            env.GEMINI_API_KEY,
          )
        : null;

    if (!story) {
      await sendTelegramText(
        env,
        chatId,
        'Вибачте, не вдалося завантажити історію треку. Спробуйте пізніше.',
      );
      return;
    }

    payload = {
      trackName,
      artistsNames,
      spotifyUrl,
      story,
    };
    await env.KV.put(storyCacheKey, JSON.stringify(payload), {
      expirationTtl: 86400,
    });
  }

  const { trackName, artistsNames, spotifyUrl, story } = payload;
  const artistsStr = artistsNames.map((n) => escapeHtml(n)).join(', ');
  const parts = [
    `<b>📜 <a href="${spotifyUrl}">${artistsStr} — ${escapeHtml(trackName)}</a></b>`,
    '',
    `<b>Про що трек:</b>\n${escapeHtml(story.meaning)}`,
    '',
    `<b>Історія та контекст:</b>\n${escapeHtml(story.context)}`,
  ];
  if (story.highlights) {
    parts.push('', `💡 <i>${escapeHtml(story.highlights)}</i>`);
  }

  await sendTelegramText(env, chatId, parts.join('\n'));
}

async function handleCallbackQuery(env, callbackQuery) {
  const data = callbackQuery.data;
  if (!data) return;

  const isDetails = data.startsWith('details_');
  const isStory = data.startsWith('story_');
  if (!isDetails && !isStory) return;

  const trackId = data.replace(/^(details|story)_/, '');
  const chatId = callbackQuery.message.chat.id;

  await fetch(
    `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/answerCallbackQuery`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQuery.id,
        text: isStory
          ? 'Завантажую історію треку...'
          : 'Завантажую інформацію...',
      }),
    },
  );

  try {
    if (isStory) {
      await handleTrackStoryCallback(env, chatId, trackId);
      return;
    }

    const accessToken = await refreshSpotifyToken(env);
    const storedDataStr = await env.KV.get(`track_data_${trackId}`);

    let artists;
    let artistsObjects;

    if (storedDataStr) {
      const parsed = JSON.parse(storedDataStr);
      artists = parsed.artists;
      artistsObjects = parsed.artistsObjects;
    } else {
      console.log(
        `[DEBUG] Cache miss for ${trackId}. Fetching track and artist info on demand.`,
      );
      const track = await spotifyFetch(
        `https://api.spotify.com/v1/tracks/${trackId}`,
        accessToken,
      );
      artistsObjects = track?.artists || [];
      const artistsNames = artistsObjects.map((a) => a.name);
      artists =
        artistsNames.length > 0
          ? await getLLMData(artistsNames, env.GEMINI_API_KEY)
          : null;

      if (artists && artists.length > 0) {
        await env.KV.put(
          `track_data_${trackId}`,
          JSON.stringify({ artists, artistsObjects }),
          { expirationTtl: 86400 },
        );
      }
    }

    if (!artists || artists.length === 0) {
      await fetch(
        `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: 'Вибачте, не вдалося завантажити інформацію про артистів. Спробуйте пізніше.',
            parse_mode: 'HTML',
          }),
        },
      );
      return;
    }

    for (let i = 0; i < artists.length; i++) {
      const artistInfo = artists[i];
      const artistObj = artistsObjects[i];

      const fullArtistData = artistObj?.id
        ? await getArtistData(artistObj.id, accessToken)
        : null;
      const photoUrl = fullArtistData?.images?.[0]?.url || null;
      const spotifyArtistUrl =
        fullArtistData?.external_urls?.spotify || '#';
      const genres = fullArtistData?.genres?.length
        ? fullArtistData.genres.join(', ')
        : 'не вказано';

      const text = `
<b>👤 <a href="${spotifyArtistUrl}">${escapeHtml(artistInfo.name)}</a></b>

<b>Жанри:</b> ${escapeHtml(genres)}

${escapeHtml(artistInfo.bio)}

🏆 Найпопулярніший трек: <i>${escapeHtml(artistInfo.top_track)}</i>
💿 Найпопулярніший альбом: <i>${escapeHtml(artistInfo.top_album)}</i>
      `.trim();

      const endpoint = photoUrl ? 'sendPhoto' : 'sendMessage';
      const payload = {
        chat_id: chatId,
        parse_mode: 'HTML',
      };

      if (photoUrl) {
        payload.photo = photoUrl;
        payload.caption = text;
      } else {
        payload.text = text;
        payload.disable_web_page_preview = true;
      }

      await fetch(
        `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${endpoint}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
    }
  } catch (error) {
    console.error('[DEBUG] Error in handleCallbackQuery:', error);
    await fetch(
      `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: 'Вибачте, сталася помилка під час завантаження інформації про артистів.',
          parse_mode: 'HTML',
        }),
      },
    );
  }
}

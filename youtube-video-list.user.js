// ==UserScript==
// @name         YouTube video metadata list
// @namespace    local.youtube-video-list
// @version      1.0.13
// @description  Open a text list of YouTube video metadata on the current page.
// @match        https://www.youtube.com/*
// @downloadURL  https://raw.githubusercontent.com/neconohitomi/youtubeVideoList/main/youtube-video-list.user.js
// @updateURL    https://raw.githubusercontent.com/neconohitomi/youtubeVideoList/main/youtube-video-list.user.js
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const HOTKEY = 'a';
  const CARD_SELECTOR = [
    'ytd-video-renderer',
    'ytd-rich-item-renderer',
    'ytd-rich-grid-media',
    'ytd-grid-video-renderer',
    'ytd-compact-video-renderer',
    'ytd-playlist-video-renderer',
    'yt-lockup-view-model',
  ].join(',');

  function textFrom(root, selectors) {
    for (const selector of selectors) {
      const element = root.querySelector(selector);
      const value = element?.textContent?.replace(/\s+/g, ' ').trim();
      if (value) return value;
    }
    return '';
  }

  function walk(value, visit) {
    if (!value || typeof value !== 'object') return;
    visit(value);
    if (Array.isArray(value)) {
      for (const item of value) walk(item, visit);
    } else {
      for (const item of Object.values(value)) walk(item, visit);
    }
  }

  function parseAssignedJson(source, variableName) {
    const marker = new RegExp(`(?:window\\.)?${variableName}\\s*=`).exec(source);
    if (!marker) return null;
    const start = source.indexOf('{', marker.index + marker[0].length);
    if (start < 0) return null;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') quoted = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try { return JSON.parse(source.slice(start, i + 1)); } catch { return null; }
      }
    }
    return null;
  }

  function getInitialData() {
    const liveData = window.ytInitialData || null;
    const hasSelectedVideoTab = (data) =>
      data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.some((item) =>
        item.tabRenderer?.selected && item.tabRenderer?.content?.richGridRenderer
      );

    if (hasSelectedVideoTab(liveData)) return liveData;

    // On YouTube SPA navigation the global can still point to the prior page.
    // Prefer the data embedded in the current document when it has the target tab.
    for (const script of document.scripts) {
      if (!script.textContent?.includes('ytInitialData')) continue;
      const data = parseAssignedJson(script.textContent, 'ytInitialData');
      if (hasSelectedVideoTab(data)) return data;
    }
    return liveData;
  }

  function extractFromInitialData(data, videos, allowedIds) {
    if (!data) return;

    walk(data, (node) => {
      const model = node.lockupViewModel;
      const metadata = model?.metadata?.lockupMetadataViewModel;
      if (!model || !metadata) return;

      let id = /^[\w-]{11}$/.test(model.contentId || '') ? model.contentId : '';
      walk(model, (part) => {
        if (!id && typeof part.videoId === 'string' && /^[\w-]{11}$/.test(part.videoId)) {
          id = part.videoId;
        }
        if (!id && typeof part.url === 'string') {
          id = part.url.match(/\/vi\/([\w-]{11})\//)?.[1] || '';
        }
      });
      if (!id || (allowedIds && !allowedIds.has(id))) return;

      const title = metadata.title?.content || '(タイトルなし)';
      const rows = metadata.metadata?.contentMetadataViewModel?.metadataRows || [];
      const rowTexts = rows.flatMap((row) => (row.metadataParts || [])
        .map((part) => part.text?.content || '')).filter(Boolean);
      const channel = rowTexts.find((text) =>
        !/回視聴|(?:\d+(?:\.\d+)?\s*(?:万|億|K|M|B))|\d+\s*(?:秒|分|時間|日|週間|か月|ヶ月|年)前/.test(text)
      ) || document.querySelector('meta[property="og:title"]')?.content || '(チャンネル名なし)';

      let duration = '';
      walk(model.contentImage?.thumbnailViewModel?.overlays, (part) => {
        const badge = part.thumbnailBadgeViewModel;
        if (!duration && typeof badge?.text === 'string' && /^\d{1,2}:\d{2}(?::\d{2})?$/.test(badge.text)) {
          duration = badge.text;
        }
      });

      if (!videos.has(id)) videos.set(id, [channel, title, duration || '(長さなし)']);
    });
  }

  function csvCell(value) {
    return `"${String(value ?? '').replace(/"/g, '""')}"`;
  }

  function parsePublishedDate(html) {
    const metaTag = (html.match(/<meta\b[^>]*>/gi) || [])
      .find((tag) => /\bitemprop\s*=\s*["']datePublished["']/i.test(tag));
    const dateTime = metaTag?.match(/\bcontent\s*=\s*(["'])(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/i);
    if (dateTime) {
      const [, , year, month, day, hour, minute, second] = dateTime;
      return [`${year}${month}${day}${hour}${minute}.${second}`, `${month}/${day}/${year} ${hour}:${minute}:${second}`];
    }

    const publishDate = html.match(/"publishDate"\s*:\s*\{\s*"simpleText"\s*:\s*"(\d{1,2})\/(\d{1,2})\/(\d{4})"/) ;
    if (publishDate) {
      const [, monthValue, dayValue, year] = publishDate;
      const month = monthValue.padStart(2, '0');
      const day = dayValue.padStart(2, '0');
      return [`${year}${month}${day}`, `${month}/${day}/${year}`];
    }
    return ['', ''];
  }

  async function fetchPublishedDate(id) {
    try {
      const response = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}`, {
        credentials: 'include',
        redirect: 'follow',
      });
      if (!response.ok) return ['', ''];
      const html = await response.text();
      return parsePublishedDate(html);
    } catch {
      return ['', ''];
    }
  }

  async function fetchDates(videos) {
    const entries = [...videos.entries()];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, async () => {
      while (next < entries.length) {
        const index = next++;
        entries[index].push(...await fetchPublishedDate(entries[index][0]));
      }
    }));
    return entries;
  }

  function collectVideos() {
    const videos = new Map();
    const rangeSelectors = [
      'ytd-app > #content > ytd-page-manager > ytd-browse > ' +
      'ytd-two-column-browse-results-renderer > #primary > ' +
      'ytd-rich-grid-renderer > #contents',
      'ytd-app > #content > ytd-page-manager > ytd-browse > ' +
      'ytd-two-column-browse-results-renderer > #primary > ' +
      'ytd-section-list-renderer > #contents > ytd-item-section-renderer > ' +
      '#contents > ytd-playlist-video-list-renderer > #contents',
    ];
    const contentAreas = rangeSelectors.flatMap((selector) => {
      const matches = document.querySelectorAll(selector);
      return matches.length === 1 ? [matches[0]] : [];
    });
    const initialData = getInitialData();
    const tabs = initialData?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
    const selectedTab = tabs.find((item) => item.tabRenderer?.selected &&
      item.tabRenderer?.content?.richGridRenderer);
    if (selectedTab) {
      extractFromInitialData(selectedTab.tabRenderer.content.richGridRenderer.contents, videos, null);
      return videos;
    }
    if (!contentAreas.length) {
        const playlistSections = [];
        walk(initialData, (node) => {
          if (node.playlistVideoListRenderer?.contents) playlistSections.push(node.playlistVideoListRenderer);
        });
        for (const section of playlistSections) extractFromInitialData(section, videos, null);
      return videos;
    }

    const allowedIds = new Set();
    for (const contents of contentAreas) {
      for (const link of contents.querySelectorAll('a[href]')) {
        try {
          const url = new URL(link.href, location.href);
          if (url.hostname === 'www.youtube.com' && url.pathname === '/watch') {
            const id = url.searchParams.get('v');
            if (id && /^[\w-]{11}$/.test(id)) allowedIds.add(id);
          }
        } catch {
          // Ignore malformed or non-video links inside the selected contents areas.
        }
      }
    }

    // YouTube's current home-page cards are stored as lockupViewModel entries
    // in ytInitialData; only include IDs also present in the selected DOM area.
    extractFromInitialData(initialData, videos, allowedIds);

    for (const link of contentAreas.flatMap((contents) => [...contents.querySelectorAll('a[href]')])) {
      let url;
      try {
        url = new URL(link.href, location.href);
      } catch {
        continue;
      }

      if (url.hostname !== 'www.youtube.com' || url.pathname !== '/watch') continue;
      const id = url.searchParams.get('v');
      if (!id || !/^[\w-]{11}$/.test(id)) continue;

      const card = link.closest(CARD_SELECTOR) || link.parentElement || document;
      const title = textFrom(card, [
        '#video-title',
        '.yt-lockup-metadata-view-model__title',
        'a#video-title-link',
      ]) ||
        link.getAttribute('title') || '(タイトルなし)';
      const channel = textFrom(card, [
        '#channel-name a',
        'ytd-channel-name #text',
        '#channel-name',
        '.yt-lockup-metadata-view-model__metadata a',
        '.yt-content-metadata-view-model__metadata-row',
      ]) || '(チャンネル名なし)';
      const duration = textFrom(card, [
        'ytd-thumbnail-overlay-time-status-renderer #text',
        'ytd-thumbnail-overlay-time-status-renderer',
        '.ytd-thumbnail-overlay-time-status-renderer',
        'yt-thumbnail-view-model .yt-thumbnail-overlay-badge__text',
        '.yt-thumbnail-overlay-badge__text',
      ]) || '(長さなし)';

      if (!videos.has(id)) videos.set(id, [channel, title, duration]);
    }

    return videos;
  }

  function openList() {
    const popup = window.open('', '_blank');
    if (!popup) return;

    popup.document.title = 'YouTube video list';
    const pre = popup.document.createElement('pre');
    const videos = collectVideos();
    popup.document.body.replaceChildren(pre);
    pre.textContent = '公開日時を取得しています…';
    fetchDates(videos).then((entries) => {
      const rows = [
        ['ID', 'チャンネル名', 'タイトル', 'アップロード日時 YYYYMMDDHHmm.SS', 'アップロード日時 MM/DD/YYYY HH:mm:ss', '動画の長さ'],
        ...entries.map(([id, values, compactDate, readableDate]) => [id, values[0], values[1], compactDate, readableDate, values[2]]),
      ];
      pre.textContent = rows.map((row) => row.map(csvCell).join(',')).join('\n');
    }).catch((error) => {
      pre.textContent = `日時処理エラー: ${error?.name || 'Error'}: ${error?.message || String(error)}`;
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.code !== 'KeyA' ||
        !event.metaKey || !event.altKey || !event.shiftKey || !event.ctrlKey ||
        event.repeat) return;

    event.preventDefault();
    event.stopPropagation();
    openList();
  }, true);
})();

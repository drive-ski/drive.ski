/**
 * drive.ski - Pure Paper + Bare Interactive Curve Controller (Hybrid A)
 *
 * Thin static PWA over precomputed v2.0 JSON (/api/v1/index.json,
 * /api/v1/feeders.json, and /api/v1/resorts/{slug}.json). Colorado ZIP codes,
 * cities, and GPS resolve 100% locally into an anonymous 6-char geohash (~0.4 mi).
 */

import {
  buildShortPath, encodeGeohash, hasOutOfRangeGeohashParam, isInRegionBounds,
  isInRegionGeohash, normalizeDirection, normalizeResortSlug, parseLatLonString, parseRouteUrl,
} from './geohash.js';
import {
  flipDirection, getRegionConfig, getRegionDefaultGeohash, getRegionDefaultHubLabel, getRegionDefaultResort,
  getRegionHubs, getRegionResortSlugs, getRegionShortName, isToMountain, resolveDirectionSemantics, setRegionConfig,
} from './core/region.js';
import {
  buildHeroJourney, buildReliabilityMeter, buildTripViewModel, formatHeroBounds, formatHourParts,
  resolveDefaultActiveHour, resolveDetourNotice, resolveFeedFreshness, resolveOpsCueForDate,
  resolvePointAtHour, resolveWindowAlertCue,
} from './view_model.js';
import { buildObservedActualStatParts } from './core/observed_actuals.js';
import { attachCurveScrub, renderWaveCurve } from './curve.js';
import {
  LIVE_REFRESH_INTERVAL_MS, RECEIPTS_CACHE_TTL_MS, RESORT_CACHE_TTL_MS, VISIBILITY_REFRESH_MIN_AGE_MS,
  bindLiveRefreshLifecycle, bindShareAndInstallControls, buildShareMessage, consumeBootPrefetch, createDeferredAnalyticsBridge,
  createTtlFeedCache, escHtml as esc, fetchJsonNoCache as fetchJson, hidePopoverById as hidePopover,
  hydrateBootFeeds, isPickerPopoverOpen, isPopoverOpen, loadSavedAppState, recordMorningWbVisit,
  saveAppState, shouldSmartFlipToReturn, showToastMessage as showToast, wireDeferredErrorAndLifecycle,
} from './core/live_refresh.js';

const STORAGE_KEY = 'drive_ski_state_v2';

let whyMod = null;
let whyModPromise = null;
let receiptsModPromise = null;
let placesMod = null;
let placesModPromise = null;
let placesReadyPromise = null;

const loadWhySheet = () =>
  whyMod
    ? Promise.resolve(whyMod)
    : (whyModPromise ||= import('./why_sheet.js')
      .then((m) => { whyMod = m; return m; })
      .catch((err) => { whyModPromise = null; throw err; }));
const loadReceiptsSheet = () =>
  (receiptsModPromise ||= import('./sheets/receipts.js').catch((err) => { receiptsModPromise = null; throw err; }));
const loadPlacesSearch = () =>
  placesMod
    ? Promise.resolve(placesMod)
    : (placesModPromise ||= import('./places_search.js')
      .then((m) => { placesMod = m; return m; })
      .catch((err) => { placesModPromise = null; throw err; }));

const analyticsBridge = createDeferredAnalyticsBridge({ loadModule: () => import('./analytics.js') });

const state = {
  index: null, indexPromise: null, feeders: null, places: null,
  resortCache: createTtlFeedCache({ ttlMs: RESORT_CACHE_TTL_MS }),
  receiptsCache: createTtlFeedCache({ ttlMs: RECEIPTS_CACHE_TTL_MS }),
  resort: getRegionDefaultResort(), dir: resolveDirectionSemantics().toMountainKey, geohash: getRegionDefaultGeohash(),
  date: null, explicitDate: false, selectedHour: null, receiptsRange: 'today', receiptsPickerOpen: false,
  vm: null, curvePoints: [], pendingTripTrigger: 'initial', lastTripEventKey: '',
  scrubTimer: null, searchMissTimer: { id: null }, lastSearchMissKey: { value: '' },
  liveRefresh: null, pendingRefreshRender: false, lastRenderedHour: null,
  swRegistration: null, hadUrlDir: false, smartFlipEvaluated: false,
};

function buildTripProps(m, vm, activePt = null) {
  if (!vm || !m) return {};
  const defHr = resolveDefaultActiveHour(vm);
  const pt = activePt || (defHr !== null ? resolvePointAtHour(vm.hourly, defHr) : vm.hourly[0]) || null;
  return m.buildTripEventProps({
    vm, activePt: pt, feeders: state.feeders, resortFeed: state.resortCache.get(state.resort),
    fallbackResort: state.resort, fallbackDir: state.dir, fallbackGeohash: state.geohash,
    detourActive: Boolean(pt && resolveDetourNotice(vm, pt)), hasAlert: Boolean(resolveWindowAlertCue(vm, pt).headline),
  });
}

function trackOriginChoice(method) {
  const { geohash, feeders } = state;
  const origin = state.vm?.origin || null;
  analyticsBridge.defer((m) => m.analytics.track('origin_selected', {
    method, origin_zone: m.toCoarseOriginZone(geohash), origin_hub_id: origin?.hubId || null,
    origin_snapped: Boolean(origin?.snapped), origin_outside_grid: m.isOriginOutsideGrid(origin, feeders),
  }));
}

function trackClientError(errorKind, err, sourceFile = 'js/app.js', line = null) {
  const errName = err?.name || 'Error';
  const resort = state.resort;
  analyticsBridge.defer(
    (m) => m.analytics.track('client_error', { error_kind: errorKind, error_name: errName, source_file: m.sanitizeErrorSource(sourceFile), line, resort }),
    { event: 'client_error', properties: { error_kind: errorKind, error_name: errName, resort } },
  );
}

function trackTripView(vm, activePt) {
  const trigger = state.pendingTripTrigger;
  if (!trigger || !vm) return;
  state.pendingTripTrigger = null;
  const resort = vm.resort?.slug || state.resort;
  const dir = vm.dir || state.dir;
  const targetDate = vm.date?.date || null;
  const originZone = String(state.geohash || '').slice(0, 4).toLowerCase() || null;
  const key = `${resort}|${dir}|${targetDate}|${originZone}|${trigger}`;
  if (key === state.lastTripEventKey && trigger !== 'initial') return;
  state.lastTripEventKey = key;
  analyticsBridge.defer(
    (m) => m.analytics.track('trip_viewed', { ...buildTripProps(m, vm, activePt), trigger }),
    { event: 'trip_viewed', properties: { resort, dir, target_date: targetDate, origin_zone: originZone, trigger } },
  );
}

const loadSavedState = () => loadSavedAppState(STORAGE_KEY);
const persistState = () => saveAppState(STORAGE_KEY, { resort: state.resort, dir: state.dir, geohash: state.geohash });

function maybeSmartFlipToReturn(resortFeed) {
  if (state.smartFlipEvaluated || state.hadUrlDir || state.explicitDate || !isToMountain(state.dir)) {
    state.smartFlipEvaluated = true;
    return;
  }
  state.smartFlipEvaluated = true;
  const fromDir = resolveDirectionSemantics().fromMountainKey;
  const flipped = shouldSmartFlipToReturn({
    localTime: resortFeed?.local_time,
    canBuildReturnVm: (todayIso) => {
      const ebVm = buildTripViewModel({ resortFeed, feeders: state.feeders, geohash: state.geohash, dir: fromDir, dateIso: todayIso });
      return Boolean(ebVm && !ebVm.pastWindow);
    },
  });
  if (flipped) {
    state.dir = fromDir;
    state.selectedHour = null;
  }
}

const getResortFeed = (slug, { force = false, fallbackToStale = true } = {}) =>
  state.resortCache.load(slug, () => fetchJson(`api/v1/resorts/${slug}.json`), { force, fallbackToStale });

async function ensureReceiptsFeed({ force = false } = {}) {
  try { return await state.receiptsCache.load('receipts', () => fetchJson('api/v1/receipts.json'), { force, fallbackToStale: true }); }
  catch { return state.receiptsCache.get('receipts'); }
}

function updateFreshnessIndicator(vm) {
  const freshEl = document.getElementById('ds-fresh');
  if (!freshEl || !vm) return;
  const fresh = resolveFeedFreshness({ generatedAtUtc: vm.generatedAtUtc, localTime: vm.localTime });
  freshEl.hidden = !fresh.isStale;
  freshEl.classList.toggle('ds-fresh--stale', fresh.isStale);
  freshEl.textContent = fresh.isStale ? fresh.text : '';
}

function syncRegionChrome() {
  const addrInput = document.getElementById('ds-address-input');
  if (addrInput) {
    const label = `${getRegionShortName() || 'Local'} ZIP code or city`;
    addrInput.placeholder = label;
    addrInput.setAttribute('aria-label', label);
  }
}

function syncBrowserUrl(vm) {
  const shortPath = buildShortPath({ resort: state.resort, dir: state.dir, geohash: state.geohash, date: vm.date.date, includeDate: vm.date.key === 'outlook' });
  const shortEl = document.getElementById('ds-short-display');
  const hostLabel = window.location.host || 'drive.ski';
  if (shortEl) shortEl.textContent = `${hostLabel}/${shortPath}`;
  try { window.history.replaceState(null, '', `./${shortPath}`); } catch { /* ignore */ }
}

function renderMadlib(vm) {
  const body = document.getElementById('ds-madlib-body');
  const dateWord = document.getElementById('ds-date-word');
  const originBtn = `<button type="button" class="ds-tap" popovertarget="ds-origin-pop" id="ds-origin-word">${esc(vm.origin.displayLabel)}</button>`;
  const resortBtn = `<button type="button" class="ds-tap" popovertarget="ds-resort-pop" id="ds-resort-word">${esc(vm.resort.short)}</button>`;
  const goingUp = isToMountain(vm.dir);
  body.innerHTML =
    goingUp
      ? `${originBtn}<span class="ds-arrow" aria-hidden="true">→</span>${resortBtn}`
      : `${resortBtn}<span class="ds-arrow" aria-hidden="true">→</span>${originBtn}`;
  dateWord.textContent = vm.date.shortLabel;

  const sheetTitle = document.getElementById('ds-resort-sheet-title');
  if (sheetTitle) sheetTitle.textContent = goingUp ? 'Destination' : 'Leaving Resort';
}

function renderHero(vm, activePt) {
  const timeEl = document.getElementById('ds-time');
  const statEl = document.getElementById('ds-stat');
  const journeyEl = document.getElementById('ds-journey');
  const opsCueEl = document.getElementById('ds-ops-cue');
  const detourEl = document.getElementById('ds-detour');

  const isScrubbed = state.selectedHour !== null;
  timeEl.classList.remove('ds-time--danger', 'ds-time--muted');
  if (journeyEl) journeyEl.hidden = true;
  if (opsCueEl) {
    opsCueEl.hidden = true;
    opsCueEl.className = 'ds-ops-cue';
  }
  if (detourEl) detourEl.hidden = true;

  if (!isScrubbed && vm.verdict === 'DONT_GO') {
    timeEl.textContent = vm.resortClosed ? 'Resort Closed' : 'Stay in Bed';
    timeEl.classList.add('ds-time--danger');
    statEl.innerHTML = vm.resortClosed
      ? `<strong>No alpine operations</strong><span>· ${esc(vm.resort.short)}</span>`
      : `<strong>Closure active</strong><span>· ${esc(vm.resort.corridorId)}</span>`;
    return;
  }

  if (!isScrubbed && vm.pastWindow) {
    const lastPt = vm.hourly[vm.hourly.length - 1] || null;
    if (vm.liveCorridor?.has_closure || lastPt?.closed) {
      timeEl.textContent = 'Stay in Bed';
      timeEl.classList.add('ds-time--danger');
      statEl.innerHTML = `<strong>Closure active</strong><span>· ${esc(vm.resort.corridorId)}</span>`;
    } else {
      const routeTxt = lastPt?.routeShort || vm.recommendedRouteShort || vm.resort.corridorId;
      timeEl.textContent = 'Now';
      statEl.innerHTML = lastPt?.durationHuman ? `<strong>${esc(lastPt.durationHuman)}</strong><span>· ${esc(routeTxt)}</span>` : `<span>${esc(routeTxt)}</span>`;
    }
    return;
  }

  const displayPt = activePt || vm.hourly[0];
  if (!displayPt) {
    timeEl.textContent = '--:--';
    statEl.textContent = 'No timing available';
    return;
  }

  const parts = formatHourParts(displayPt.hour);
  timeEl.innerHTML = `${esc(parts.main)}<span class="ds-ampm">${esc(parts.ampm)}</span>`;

  if (displayPt.past && Number.isFinite(displayPt.actualS)) {
    const p = buildObservedActualStatParts(displayPt);
    const deltaHtml = p.deltaText ? `<span class="${p.deltaClass}">${esc(p.deltaText)}</span>` : '';
    statEl.innerHTML = `<strong>${esc(p.actualTxt)}</strong><span>· ${esc(p.estPrefix)} ${esc(p.estHuman)}</span>${deltaHtml}`;
    return;
  }

  if (displayPt.past && displayPt.actualClosed) {
    const routeTxt = displayPt.actualRoute || vm.resort.corridorId;
    statEl.innerHTML =
      `<strong>Closed on ${esc(routeTxt)}</strong>` +
      `<span>· est. ${esc(displayPt.durationHuman)}</span>`;
    return;
  }

  const baseDur = displayPt.durationHuman || '';
  const boundsTxt = formatHeroBounds(displayPt);
  const boundsHtml = boundsTxt ? ` <span class="ds-bounds">${esc(boundsTxt)}</span>` : '';
  const routeTxt = displayPt.routeShort || vm.recommendedRouteShort || vm.resort.corridorId;
  statEl.innerHTML =
    `<strong>${esc(baseDur)}</strong>${boundsHtml}` +
    `<span>· ${esc(routeTxt)}</span>`;

  const journey = buildHeroJourney(vm, displayPt);
  if (journeyEl && journey) {
    const refCls = journey.tone === 'warn' ? 'ds-journey__ref ds-journey__ref--warn' : 'ds-journey__ref';
    const refHtml = journey.refText ? `<span class="${refCls}">${esc(journey.refText)}</span>` : '';
    journeyEl.innerHTML =
      `<span>${esc(journey.step1Label)} <strong>${esc(journey.step1Time)}</strong></span>` +
      `<span class="ds-journey__arr" aria-hidden="true">→</span>` +
      `<span>${esc(journey.midText)}</span>` +
      `<span class="ds-journey__arr" aria-hidden="true">→</span>` +
      `<span>${esc(journey.step2Label)} <strong>${esc(journey.step2Time)}</strong></span>${refHtml}`;
    journeyEl.hidden = false;
  }

  if (opsCueEl && (vm.resort?.opsContext || journey?.activeLot?.turnoverActive)) {
    const opsSummary = resolveOpsCueForDate(vm.resort?.opsContext || null, vm.date?.date || null, {
      isToday: vm.date?.key === 'today',
      activeLot: journey?.activeLot || null,
    });
    const cue = opsSummary?.cue;
    if (cue?.text) {
      opsCueEl.className = cue.tone === 'warn' ? 'ds-ops-cue ds-ops-cue--warn' : cue.tone === 'ok' ? 'ds-ops-cue ds-ops-cue--ok' : 'ds-ops-cue';
      opsCueEl.innerHTML = `<span class="ds-ops-cue__dot" aria-hidden="true"></span><span>${esc(cue.text)}</span><span class="ds-ops-cue__chev" aria-hidden="true">›</span>`;
      opsCueEl.hidden = false;
    }
  }

  const detour = resolveDetourNotice(vm, displayPt);
  if (detourEl && detour) {
    detourEl.innerHTML =
      `<span class="ds-detour__dot" aria-hidden="true"></span>` +
      `<span class="ds-detour__route">Detour: ${esc(detour.detourName)}</span>` +
      `<span class="ds-detour__sep" aria-hidden="true">·</span>` +
      `<span class="ds-detour__cause">${esc(detour.closedLabel)}</span>`;
    detourEl.hidden = false;
  }
}

function renderConfidence(vm, activePt) {
  const secEl = document.getElementById('ds-meta-section');
  const obsEl = document.getElementById('ds-obs-text');
  const alertEl = document.getElementById('ds-alert-text');
  if (!secEl || !obsEl || !alertEl) return;

  const isPastView = Boolean((!activePt && vm?.pastWindow) || activePt?.past);
  const obsText = isPastView ? buildReliabilityMeter(vm, activePt).text : '';
  obsEl.textContent = obsText;

  const hourAlert = resolveWindowAlertCue(vm, activePt);
  alertEl.className = '';
  if (hourAlert.headline) {
    alertEl.textContent = hourAlert.headline;
    alertEl.className = hourAlert.tone === 'danger' ? 'ds-meta-danger' : 'ds-meta-warn';
  } else {
    alertEl.textContent = '';
  }
  secEl.hidden = !obsText && !hourAlert.headline;
}

function renderWhySheet(vm, activePt) {
  if (!vm) return;
  const apply = (m) => {
    m.renderWhySheetContent({
      titleEl: document.getElementById('ds-why-title'),
      subEl: document.getElementById('ds-why-sub'),
      bodyEl: document.getElementById('ds-why-body'),
      vm,
      activePt,
      onJumpHour: (hr) => {
        const fromHour = state.selectedHour !== null ? state.selectedHour : (state.vm?.bestHour ?? null);
        const curVm = state.vm;
        analyticsBridge.defer((am) => {
          am.analytics.track('why_hour_jumped', {
            ...buildTripProps(am, curVm, activePt),
            from_hour: fromHour,
            to_hour: hr,
          });
        });
        hidePopover('ds-why-pop');
        selectHour(hr);
      },
    });
  };
  if (whyMod) {
    apply(whyMod);
    return;
  }
  void loadWhySheet().then((m) => {
    if (m && state.vm === vm) apply(m);
  });
}

function renderResortPicker() {
  const resortGrid = document.getElementById('ds-resort-grid');
  if (!resortGrid || !state.index?.resorts) return;
  resortGrid.innerHTML = state.index.resorts
    .map(
      (r) =>
        `<button type="button" class="ds-choice" data-slug="${esc(r.slug)}" aria-pressed="${r.slug === state.resort}">${esc(r.name)}</button>`,
    )
    .join('');
  resortGrid.querySelectorAll('.ds-choice').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextSlug = btn.dataset.slug;
      const prevSlug = state.resort;
      const prevVm = state.vm;
      state.resort = nextSlug;
      state.selectedHour = null;
      state.pendingTripTrigger = 'resort_pick';
      if (nextSlug && nextSlug !== prevSlug && prevVm) {
        const prevPt = prevVm.bestHour !== null ? prevVm.hourly.find((h) => h.hour === prevVm.bestHour) : prevVm.hourly[0];
        analyticsBridge.defer((m) => {
          m.analytics.track('resort_switched', {
            ...buildTripProps(m, prevVm, prevPt),
            from_resort: prevSlug,
            to_resort: nextSlug,
            from_verdict: prevVm.verdict || null,
            from_detour_active: Boolean(prevPt && resolveDetourNotice(prevVm, prevPt)),
          });
        });
      }
      persistState();
      hidePopover('ds-resort-pop');
      await loadAndRender();
    });
  });
}

function renderPickers(vm) {
  const hubGrid = document.getElementById('ds-hub-grid');
  if (hubGrid) {
    hubGrid.innerHTML = getRegionHubs().map(
      (h) =>
        `<button type="button" class="ds-choice" data-geohash="${esc(h.geohash)}" aria-pressed="${vm.origin.snapped && vm.origin.hubId === h.id}">${esc(h.short)}</button>`,
    ).join('');
    hubGrid.querySelectorAll('.ds-choice').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.geohash = btn.dataset.geohash;
        state.selectedHour = null;
        state.pendingTripTrigger = 'origin_pick';
        persistState();
        hidePopover('ds-origin-pop');
        renderAll();
        trackOriginChoice('hub_pill');
      });
    });
  }

  renderResortPicker();

  const dateGrid = document.getElementById('ds-date-grid');
  if (dateGrid) {
    dateGrid.innerHTML = vm.dayOptions
      .map(
        (d) =>
          `<button type="button" class="ds-choice" data-date="${esc(d.date)}" aria-pressed="${d.date === vm.date.date}">${esc(d.shortLabel)}</button>`,
      )
      .join('');
    dateGrid.querySelectorAll('.ds-choice').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.date = btn.dataset.date;
        state.explicitDate = true;
        state.selectedHour = null;
        state.pendingTripTrigger = 'date_pick';
        hidePopover('ds-date-pop');
        renderAll();
      });
    });
  }
}

async function renderReceiptsSheet() {
  const body = document.getElementById('ds-receipts-body');
  if (!body) return;
  let mod;
  let receipts;
  try {
    [mod, receipts] = await Promise.all([loadReceiptsSheet(), ensureReceiptsFeed()]);
  } catch {
    body.textContent = 'Accuracy data unavailable right now.';
    return;
  }
  if (!mod || !receipts) {
    body.textContent = 'Accuracy data unavailable right now.';
    return;
  }
  mod.renderReceiptsSheetContent({
    rangeBtn: document.getElementById('ds-receipts-range'),
    subEl: document.getElementById('ds-receipts-sub'),
    bodyEl: body,
    receipts, resortSlug: state.resort, resortName: state.vm?.resort?.short || state.vm?.resort?.name || '',
    rangeKey: state.receiptsRange,
    showPicker: state.receiptsPickerOpen,
    onTogglePicker: () => {
      state.receiptsPickerOpen = !state.receiptsPickerOpen;
      renderReceiptsSheet();
    },
    onSelectRange: (nextRange) => {
      state.receiptsRange = nextRange;
      state.receiptsPickerOpen = false;
      renderReceiptsSheet();
    },
  });
}

function selectHour(hr) {
  if (!state.vm) return;
  const next = hr;
  if (next !== state.selectedHour) {
    state.selectedHour = next;
    renderAll();
    clearTimeout(state.scrubTimer);
    state.scrubTimer = setTimeout(() => {
      if (!state.vm) return;
      const curVm = state.vm;
      const scrubbedPt = resolvePointAtHour(curVm.hourly, hr);
      if (!scrubbedPt) return;
      analyticsBridge.defer((m) => {
        const baseProps = buildTripProps(m, curVm, scrubbedPt);
        m.analytics.track('curve_scrubbed', {
          ...baseProps,
          scrub_hour: Math.round(hr),
          hour_offset: Number.isFinite(curVm.bestHour) ? Math.round((hr - curVm.bestHour) * 4) / 4 : null,
          scrub_duration_s: Number.isFinite(scrubbedPt.durationS) ? Math.round(scrubbedPt.durationS) : null,
          is_past_observed: Boolean(scrubbedPt.past && (Number.isFinite(scrubbedPt.actualS) || scrubbedPt.actualClosed)),
          scrub_confidence_pct: Number.isFinite(scrubbedPt.confidence) ? Math.round(scrubbedPt.confidence) : null,
        });
      });
    }, 400);
  }
}

function renderAll() {
  const resortFeed = state.resortCache.get(state.resort);
  if (!resortFeed) return;
  maybeSmartFlipToReturn(resortFeed);

  const vm = buildTripViewModel({
    resortFeed,
    feeders: state.feeders,
    geohash: state.geohash,
    dir: state.dir,
    dateIso: state.explicitDate ? state.date : null,
  });
  if (!vm) return;
  recordMorningWbVisit(vm, { isGoingUp: isToMountain(vm.dir), fallbackResort: state.resort });
  state.vm = vm;
  state.date = vm.date.date;
  state.pendingRefreshRender = false;
  state.lastRenderedHour = new Date().getHours();

  updateFreshnessIndicator(vm);

  const activeHour = state.selectedHour !== null ? state.selectedHour : resolveDefaultActiveHour(vm);
  const activePt =
    (activeHour !== null ? resolvePointAtHour(vm.hourly, activeHour) : null) ||
    (!vm.pastWindow ? vm.hourly[0] : null);

  renderMadlib(vm);
  renderHero(vm, activePt);
  state.curvePoints = renderWaveCurve({
    host: document.getElementById('ds-wave-host'),
    axis: document.getElementById('ds-axis'),
    vm,
    activePt,
    isScrubbed: state.selectedHour !== null,
    onSelectHour: selectHour,
  });
  renderConfidence(vm, activePt);
  renderPickers(vm);
  if (isPopoverOpen('ds-why-pop')) {
    renderWhySheet(vm, activePt);
  }
  syncBrowserUrl(vm);
  document.title = `${vm.origin.displayLabel} -> ${vm.resort.short} | ${window.location.host || 'drive.ski'}`;
  trackTripView(vm, activePt);
}

async function loadAndRender() {
  const requestedSlug = state.resort;
  try {
    await getResortFeed(requestedSlug);
    if (requestedSlug !== state.resort) return;
    renderAll();
    state.liveRefresh?.markFresh();
  } catch (err) {
    if (requestedSlug !== state.resort) return;
    trackClientError('resort_load', err);
    const statEl = document.getElementById('ds-stat');
    if (statEl) statEl.textContent = 'Unable to load corridor feed.';
  }
}

function safeRenderPreservingWhyScroll() {
  const whyBody = document.getElementById('ds-why-body');
  const savedWhyScroll = whyBody ? whyBody.scrollTop : 0;
  try {
    renderAll();
    if (whyBody && savedWhyScroll > 0) whyBody.scrollTop = savedWhyScroll;
  } catch (err) {
    trackClientError('render', err);
  }
}

async function refreshLiveData() {
  const slug = state.resort;
  const prevGen = state.vm?.generatedAtUtc || null;
  const [indexRes, resortRes] = await Promise.allSettled([
    fetchJson('api/v1/index.json'),
    getResortFeed(slug, { force: true, fallbackToStale: false }),
  ]);
  if (indexRes.status === 'fulfilled' && indexRes.value) {
    state.index = indexRes.value;
    if (indexRes.value.region) setRegionConfig(indexRes.value.region, indexRes.value.hubs || null, indexRes.value.resorts || null);
    syncRegionChrome();
  }
  if (resortRes.status !== 'fulfilled') {
    updateFreshnessIndicator(state.vm);
    return false;
  }
  if (slug !== state.resort) return true;

  const nextGen = resortRes.value?.generated_at_utc || null;
  const hourNow = new Date().getHours();
  const shouldRerender = !state.vm || prevGen !== nextGen || state.lastRenderedHour !== hourNow;
  if (!shouldRerender) {
    updateFreshnessIndicator(state.vm);
  } else if (isPickerPopoverOpen()) {
    state.pendingRefreshRender = true;
  } else {
    safeRenderPreservingWhyScroll();
  }

  if (isPopoverOpen('ds-receipts-pop') && !state.receiptsCache.isFresh('receipts')) {
    void renderReceiptsSheet();
  }
  return true;
}

function ensurePlacesReady() {
  if (placesMod && state.places) return Promise.resolve({ mod: placesMod, places: state.places });
  placesReadyPromise ||= Promise.all([
    loadPlacesSearch().catch(() => null),
    state.places ? Promise.resolve(state.places) : fetchJson('api/v1/places.json', { cache: 'default' }).catch(() => null),
  ]).then(([mod, places]) => {
    if (places) state.places = places;
    if (!mod || !state.places) placesReadyPromise = null;
    return { mod, places: state.places };
  });
  return placesReadyPromise;
}

function wireOriginSearch() {
  const input = document.getElementById('ds-address-input');
  const suggest = document.getElementById('ds-suggest');
  const gpsBtn = document.getElementById('ds-gps-btn');
  if (!input || !suggest) return;

  const setSuggestOpen = (open) => {
    suggest.hidden = !open;
    input.setAttribute('aria-expanded', String(Boolean(open)));
  };

  const selectZone = (gh, method = 'local_place') => {
    state.geohash = gh;
    state.selectedHour = null;
    state.pendingTripTrigger = 'origin_pick';
    input.value = '';
    setSuggestOpen(false);
    suggest.innerHTML = '';
    persistState();
    hidePopover('ds-origin-pop');
    renderAll();
    trackOriginChoice(method);
    showToast(`Anonymous zone ${state.geohash}`);
  };

  let latestTopChoice = null;

  document.getElementById('ds-origin-pop')?.addEventListener('beforetoggle', (e) => {
    if (e.newState === 'open') void ensurePlacesReady();
  });
  input.addEventListener('focus', () => { void ensurePlacesReady(); });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && latestTopChoice) {
      e.preventDefault();
      selectZone(latestTopChoice.gh, latestTopChoice.method);
    }
  });

  const renderSuggestions = (q) => {
    const matches = placesMod ? placesMod.searchLocalPlaces(state.places, q, 6) : [];
    const am = analyticsBridge.getModule();
    if (matches.length === 0 && q.length >= 3 && am) {
      am.trackDebouncedSearchMiss(am.analytics, state.searchMissTimer, state.lastSearchMissKey, {
        query: q, hasStreetOptIn: false, resort: state.resort,
      });
    } else {
      clearTimeout(state.searchMissTimer.id);
    }

    if (matches.length > 0) {
      latestTopChoice = { gh: matches[0].geohash, method: 'local_place' };
      suggest.innerHTML = matches
        .map(
          (m, idx) =>
            `<button type="button" class="ds-suggest__item" data-local="${idx}" role="option"><span>${esc(m.label)} <span class="ds-suggest__meta">· ${esc(m.sub)}</span></span><span class="ds-suggest__sub">${esc(m.geohash)}</span></button>`,
        )
        .join('');
      setSuggestOpen(true);
      suggest.querySelectorAll('[data-local]').forEach((btn) => {
        btn.addEventListener('click', () => selectZone(matches[Number(btn.dataset.local)].geohash, 'local_place'));
      });
      return;
    }

    if (placesMod?.looksLikeStreetQuery(q)) {
      suggest.innerHTML = `<div class="ds-suggest__item"><span>Enter your 5-digit ${esc(getRegionShortName())} ZIP code, city, or tap GPS</span></div>`;
      setSuggestOpen(true);
      return;
    }

    if (q.length >= 3) {
      suggest.innerHTML = `<div class="ds-suggest__item"><span>No ${esc(getRegionShortName())} ZIP or city match; try a 5-digit ZIP or GPS</span></div>`;
      setSuggestOpen(true);
      return;
    }

    setSuggestOpen(false);
    suggest.innerHTML = '';
  };

  input.addEventListener('input', () => {
    const q = input.value.trim();
    latestTopChoice = null;
    if (q.length < 2) {
      clearTimeout(state.searchMissTimer.id);
      setSuggestOpen(false);
      suggest.innerHTML = '';
      return;
    }

    const direct = parseLatLonString(q);
    if (direct) {
      const gh = encodeGeohash(direct.lat, direct.lon, 6);
      latestTopChoice = { gh, method: 'coords' };
      suggest.innerHTML = `<button type="button" class="ds-suggest__item" role="option"><span>Use coordinates</span><span class="ds-suggest__sub">${esc(gh)}</span></button>`;
      setSuggestOpen(true);
      suggest.querySelector('button').addEventListener('click', () => selectZone(gh, 'coords'));
      return;
    }

    if (!placesMod || !state.places) {
      void ensurePlacesReady().then(() => {
        if (input.value.trim() === q) renderSuggestions(q);
      });
      return;
    }
    renderSuggestions(q);
  });

  gpsBtn?.addEventListener('click', () => {
    if (!navigator.geolocation) return showToast('Location unavailable');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords || {};
        if (!isInRegionBounds(latitude, longitude)) {
          state.geohash = getRegionDefaultGeohash();
          state.selectedHour = null;
          persistState();
          hidePopover('ds-origin-pop');
          renderAll();
          showToast(`Outside ${getRegionShortName()} coverage; showing ${getRegionDefaultHubLabel()}`);
          return;
        }
        selectZone(encodeGeohash(latitude, longitude, 6), 'gps');
      },
      () => {
        trackClientError('gps_denied', { name: 'GeolocationError' });
        showToast('Location permission denied');
      },
      { enableHighAccuracy: false, timeout: 7000 },
    );
  });
}

function wireControls() {
  document.getElementById('ds-flip-dir')?.addEventListener('click', () => {
    state.dir = flipDirection(state.dir);
    state.selectedHour = null;
    state.pendingTripTrigger = 'dir_flip';
    persistState();
    renderAll();
  });

  bindShareAndInstallControls({
    win: window,
    doc: document,
    nav: navigator,
    getShareUrl: () => `${window.location.origin || 'https://drive.ski'}/${buildShortPath({
      resort: state.resort, dir: state.dir, geohash: state.geohash,
      date: state.date, includeDate: state.vm?.date?.key === 'outlook',
    })}`,
    getShareText: () => buildShareMessage(state.vm, state.vm ? getCurrentActivePoint(state.vm) : null, window.location.host || 'drive.ski'),
    onShared: (shareMethod) => {
      const curVm = state.vm;
      analyticsBridge.defer((m) => m.analytics.track('link_shared', { ...buildTripProps(m, curVm), share_method: shareMethod }));
    },
    onInstalled: (outcome) => analyticsBridge.defer((m) => m.analytics.track('pwa_installed', { outcome })),
    showToast,
  });

  document.getElementById('ds-resort-pop')?.addEventListener('beforetoggle', (e) => {
    if (e.newState === 'open' && !state.index && state.indexPromise) {
      void state.indexPromise.then(() => renderResortPicker());
    }
  });

  document.getElementById('ds-why-pop')?.addEventListener('beforetoggle', (e) => {
    if (e.newState === 'open' && state.vm) {
      const curVm = state.vm;
      const activePt = getCurrentActivePoint(curVm);
      renderWhySheet(curVm, activePt);
      analyticsBridge.defer((m) => m.analytics.track('why_opened', buildTripProps(m, curVm, activePt)));
    }
  });

  document.getElementById('ds-receipts-pop')?.addEventListener('beforetoggle', (e) => {
    if (e.newState === 'open') {
      const targetDate = state.vm?.date?.date || null;
      const { resort, dir } = state;
      analyticsBridge.defer((m) => m.analytics.track('receipts_opened', { resort, dir, target_date: targetDate }));
      renderReceiptsSheet();
    }
  });
  document.getElementById('ds-feedback-pop')?.addEventListener('beforetoggle', (e) => {
    if (e.newState !== 'open') return;
    analyticsBridge.defer((m) => m.analytics.track('feedback_opened', { resort: state.resort, dir: state.dir }));
    void import('./sheets/feedback.js').then((m) => m.initFeedbackSheet({ getContext: () => ({ region: getRegionConfig()?.region_id, resort: state.resort, direction: state.dir, date: state.vm?.date?.date || state.date || null, origin_geohash: state.geohash, verdict: state.vm?.verdict || null, feed_generated_at: state.vm?.generatedAtUtc || null, page_path: window.location.pathname }), onSubmitted: () => analyticsBridge.defer((a) => a.analytics.track('feedback_submitted', { resort: state.resort, dir: state.dir })) }));
  });

  wireDeferredErrorAndLifecycle({
    win: window,
    analyticsBridge,
    trackClientError,
    getTripProps: (m) => buildTripProps(m, state.vm),
  });

  attachCurveScrub(
    document.getElementById('ds-wave-host'),
    () => state.curvePoints,
    selectHour,
    () => state.vm?.minDepartHr ?? null,
  );
  wireOriginSearch();
}

function schedulePostPaintHydration() {
  setTimeout(() => { void analyticsBridge.load(); }, 0);
  const prefetchWhy = () => { void loadWhySheet().catch(() => {}); };
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(prefetchWhy, { timeout: 1500 });
  else setTimeout(prefetchWhy, 1000);
}

function getCurrentActivePoint(vm) {
  const hr = state.selectedHour !== null ? state.selectedHour : resolveDefaultActiveHour(vm);
  return (hr !== null ? resolvePointAtHour(vm.hourly, hr) : null) || (!vm.pastWindow ? vm.hourly[0] : null);
}

function resolveRouteSelection(loc, saved, cur = {}) {
  const parsed = parseRouteUrl(loc.search, loc.hash, loc.pathname);
  const urlGeohashOutOfRange = !parsed.geohash && hasOutOfRangeGeohashParam(loc.search, loc.hash, loc.pathname);
  return {
    parsed,
    urlGeohashOutOfRange,
    resort: normalizeResortSlug(parsed.resort) || normalizeResortSlug(saved.resort) || normalizeResortSlug(cur.resort) || getRegionDefaultResort(),
    dir: normalizeDirection(parsed.dir) || normalizeDirection(cur.dir) || normalizeDirection(saved.dir) || resolveDirectionSemantics().toMountainKey,
    geohash:
      (isInRegionGeohash(parsed.geohash) && parsed.geohash) ||
      (isInRegionGeohash(cur.geohash) && cur.geohash) ||
      (!urlGeohashOutOfRange && isInRegionGeohash(saved.geohash) && saved.geohash) ||
      getRegionDefaultGeohash(),
  };
}

async function init() {
  const saved = loadSavedState();
  const initLocation = { search: window.location.search, hash: window.location.hash, pathname: window.location.pathname };
  const initial = resolveRouteSelection(initLocation, saved);
  const { parsed, urlGeohashOutOfRange } = initial;

  state.resort = initial.resort;
  state.hadUrlDir = Boolean(parsed.dir);
  state.dir = initial.dir;
  state.geohash = initial.geohash;
  if (parsed.date) { state.date = parsed.date; state.explicitDate = true; }
  const initialBootIncomplete =
    !getRegionConfig()?.coverage_bounds || getRegionHubs().length === 0 || getRegionResortSlugs().size === 0 || !state.resort || !state.geohash;

  const hadUrlRoute = Boolean(parsed.resort || parsed.geohash || parsed.dir || parsed.date);
  const hadSavedState = Boolean(saved.resort || saved.geohash || saved.dir);
  const entrySource = hadUrlRoute ? (hadSavedState ? 'returning_link' : 'shared_link') : (hadSavedState ? 'returning_saved' : 'direct');
  analyticsBridge.defer(
    (m) => m.analytics.trackSessionStart({ hadUrlRoute, hadSavedState }),
    { event: 'session_start', properties: { entry_source: entrySource } },
  );

  syncRegionChrome();
  wireControls();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => { state.swRegistration = reg; })
      .catch(() => {});
  }

  let postPaintScheduled = false;
  const triggerPostPaintOnce = () => {
    if (postPaintScheduled) return;
    postPaintScheduled = true;
    schedulePostPaintHydration();
  };

  const { indexPromise } = await hydrateBootFeeds({
    resort: state.resort, resortCache: state.resortCache, boot: consumeBootPrefetch(window), fetchJson,
    onIndex: (idx) => {
      state.index = idx;
      if (idx?.region) setRegionConfig(idx.region, idx.hubs || null, idx.resorts || null);
      syncRegionChrome();
      const next = resolveRouteSelection(initLocation, saved, state);
      const resortChanged = Boolean(next.resort && next.resort !== state.resort);
      const changed = resortChanged || (next.geohash && next.geohash !== state.geohash) || (next.dir && next.dir !== state.dir);
      if (initialBootIncomplete || changed) {
        if (next.resort) state.resort = next.resort;
        if (next.geohash) state.geohash = next.geohash;
        if (next.dir) state.dir = next.dir;
        if (next.parsed.dir) state.hadUrlDir = true;
        if (next.parsed.date && !state.explicitDate) { state.date = next.parsed.date; state.explicitDate = true; }
        renderResortPicker();
        if (resortChanged) void loadAndRender();
        else if (state.resortCache.get(state.resort)) renderAll();
        return;
      }
      renderResortPicker();
      if (state.vm) renderPickers(state.vm);
    },
    onPreview: ({ feedersData }) => {
      if (feedersData) state.feeders = feedersData;
      state.pendingTripTrigger = null;
      try { renderAll(); triggerPostPaintOnce(); } catch { /* live render recovers */ }
    },
    onLive: ({ resortData, feedersData, previewGen, previewHadFeeders }) => {
      if (!resortData) return;
      if (feedersData) state.feeders = feedersData;
      const needsRender = !previewGen || !state.vm || resortData.generated_at_utc !== previewGen || Boolean(state.feeders) !== previewHadFeeders;
      state.pendingTripTrigger = 'initial';
      try {
        if (needsRender) renderAll();
        else trackTripView(state.vm, getCurrentActivePoint(state.vm));
        if (urlGeohashOutOfRange) showToast(`Outside ${getRegionShortName()} coverage; showing ${getRegionDefaultHubLabel()}`);
      } catch (err) {
        trackClientError('render', err);
        const statEl = document.getElementById('ds-stat');
        if (statEl) statEl.textContent = 'Display error. Reload to refresh.';
      }
      triggerPostPaintOnce();
    },
    onError: (err, { previewGen }) => {
      if (previewGen && state.vm) {
        state.pendingTripTrigger = 'initial';
        trackTripView(state.vm, getCurrentActivePoint(state.vm));
        updateFreshnessIndicator(state.vm);
      } else {
        trackClientError('feed_load', err);
        const statEl = document.getElementById('ds-stat');
        if (statEl) statEl.textContent = 'Unable to load live feed.';
      }
      triggerPostPaintOnce();
    },
  });
  state.indexPromise = indexPromise;
  state.liveRefresh = bindLiveRefreshLifecycle({
    refresh: refreshLiveData, getSwRegistration: () => state.swRegistration,
    onPendingRenderRelease: () => { if (state.pendingRefreshRender) { state.pendingRefreshRender = false; safeRenderPreservingWhyScroll(); } },
    intervalMs: LIVE_REFRESH_INTERVAL_MS, minVisibilityAgeMs: VISIBILITY_REFRESH_MIN_AGE_MS,
  });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') init();

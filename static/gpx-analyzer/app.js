/**
 * =========================================================================
 * 1. PWA SETUP (Inline Web App Manifest + Offline Service Worker)
 * =========================================================================
 */
(function setupPWA() {
  // Build dynamic Web App Manifest via Blob URL so the single HTML file is installable
  const manifest = {
    name: "GPX Run Analyzer",
    short_name: "GPX Analyzer",
    description: "Offline-Ready GPX Running Telemetry, Kilometer Splits, Heart Rate, and Elevation Analyzer.",
    start_url: "./",
    display: "standalone",
    background_color: "#020617",
    theme_color: "#f97316",
    icons: [
      {
        src: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 192 192'%3E%3Crect width='192' height='192' rx='44' fill='%23f97316'/%3E%3Cpath d='M44 128 L76 72 L108 104 L148 52' stroke='white' stroke-width='14' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3Ccircle cx='148' cy='52' r='12' fill='white'/%3E%3C/svg%3E",
        sizes: "192x192",
        type: "image/svg+xml",
        purpose: "any maskable"
      },
      {
        src: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 512 512'%3E%3Crect width='512' height='512' rx='112' fill='%23f97316'/%3E%3Cpath d='M120 340 L204 192 L288 276 L392 140' stroke='white' stroke-width='36' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3Ccircle cx='392' cy='140' r='30' fill='white'/%3E%3C/svg%3E",
        sizes: "512x512",
        type: "image/svg+xml",
        purpose: "any maskable"
      }
    ]
  };

  const manifestBlob = new Blob([JSON.stringify(manifest)], { type: 'application/manifest+json' });
  const manifestURL = URL.createObjectURL(manifestBlob);
  document.getElementById('pwa-manifest').setAttribute('href', manifestURL);

  // Register inline Service Worker when hosted over HTTP/HTTPS
  if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.protocol === 'http:')) {
    const swCode = `
          const CACHE_NAME = 'gpx-run-analyzer-en-v1';
          const ASSETS = ['./', 'https://cdn.tailwindcss.com'];
          self.addEventListener('install', (event) => {
            event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS).catch(() => {})));
            self.skipWaiting();
          });
          self.addEventListener('activate', (event) => {
            event.waitUntil(self.clients.claim());
          });
          self.addEventListener('fetch', (event) => {
            event.respondWith(
              caches.match(event.request).then((cached) => cached || fetch(event.request).catch(() => cached))
            );
          });
        `;
    try {
      const swBlob = new Blob([swCode], { type: 'application/javascript' });
      const swUrl = URL.createObjectURL(swBlob);
      navigator.serviceWorker.register(swUrl).catch(() => { });
    } catch (err) {
      // Graceful fallback when running in restricted sandbox environments
    }
  }

  // Listen for native PWA install prompt
  let deferredPrompt = null;
  const installBtn = document.getElementById('btn-install-pwa');

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    installBtn.classList.remove('hidden');
    installBtn.classList.add('inline-flex');
  });

  installBtn.addEventListener('click', async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === 'accepted') {
        showToast('GPX Run Analyzer installed successfully!', 'success');
        installBtn.classList.add('hidden');
      }
      deferredPrompt = null;
    } else {
      showToast('Use your browser menu ("Install App" or "Add to Home Screen") to install this PWA.', 'info');
    }
  });
})();

/**
 * =========================================================================
 * 2. APPLICATION STATE & TOAST NOTIFICATIONS
 * =========================================================================
 */
const state = {
  activities: [],          // Array of parsed GPX activity objects
  activeIndex: 0,          // Currently displayed activity index
  useMovingTime: true,     // Moving Time vs Elapsed Time switch
  splitStepMeters: 1000,   // Default split interval: 1.00 km
  highlightedSplitIdx: null,
  mapColorMode: 'pace',    // 'pace' or 'elevation' route coloring
  seriesVisibility: {
    pace: true,
    hr: true,
    ele: true
  },
  mapTransform: null,      // Stores projection helpers & milestone coordinates for hit-testing
  hoverPointIndex: null,
  chartHoverIdx: null,
  chartSamples: []
};

// Display non-intrusive toast notifications (replaces alert())
function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  const styles = {
    info: 'bg-slate-900 dark:bg-slate-800 text-white border-slate-700',
    success: 'bg-emerald-600 text-white border-emerald-500',
    error: 'bg-rose-600 text-white border-rose-500'
  };
  toast.className = `pointer-events-auto px-4 py-3 rounded-2xl shadow-xl border text-xs sm:text-sm font-medium flex items-center justify-between gap-3 transition-all duration-300 transform translate-y-2 opacity-0 ${styles[type] || styles.info}`;
  toast.innerHTML = `<span>${message}</span>`;
  container.appendChild(toast);

  requestAnimationFrame(() => {
    toast.classList.remove('translate-y-2', 'opacity-0');
  });

  setTimeout(() => {
    toast.classList.add('opacity-0', 'translate-y-2');
    setTimeout(() => toast.remove(), 300);
  }, 3400);
}

/**
 * =========================================================================
 * 3. GEOSPATIAL ENGINE & GPX XML PARSER
 * =========================================================================
 */

// Haversine formula to compute great-circle surface distance in meters
function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Extract heart rate from GPX extensions across all vendor namespaces (<ns3:hr>, <gpxtpx:hr>, <hr>)
function extractHeartRate(trkpt) {
  const selectors = ['hr', 'ns3\\:hr', 'gpxtpx\\:hr', 'heartrate'];
  for (const sel of selectors) {
    const el = trkpt.querySelector(sel);
    if (el && el.textContent) {
      const val = parseFloat(el.textContent.trim());
      if (!isNaN(val) && val > 25 && val < 245) return val;
    }
  }
  // Fallback scan across descendant tags matching localName === 'hr'
  const descendants = trkpt.getElementsByTagName('*');
  for (let i = 0; i < descendants.length; i++) {
    const localName = (descendants[i].localName || descendants[i].nodeName).toLowerCase();
    if (localName === 'hr' || localName.endsWith(':hr') || localName === 'heartrate') {
      const val = parseFloat(descendants[i].textContent.trim());
      if (!isNaN(val) && val > 25 && val < 245) return val;
    }
  }
  return null;
}

// Parse raw GPX XML string into a structured telemetry object
function parseGPX(xmlString, fileName = 'Activity.gpx') {
  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(xmlString, 'application/xml');

  if (xmlDoc.querySelector('parsererror')) {
    throw new Error('Invalid or corrupted GPX XML file.');
  }

  const nameEl = xmlDoc.querySelector('trk > name') || xmlDoc.querySelector('metadata > name');
  const activityName = nameEl && nameEl.textContent.trim()
    ? nameEl.textContent.trim()
    : fileName.replace(/\.gpx$/i, '');

  const trkpts = Array.from(xmlDoc.querySelectorAll('trkpt'));
  if (trkpts.length < 2) {
    const rtepts = Array.from(xmlDoc.querySelectorAll('rtept'));
    if (rtepts.length < 2) {
      throw new Error('GPX file does not contain enough GPS trackpoints (<trkpt>).');
    }
    trkpts.push(...rtepts);
  }

  const rawPoints = [];
  for (let i = 0; i < trkpts.length; i++) {
    const pt = trkpts[i];
    const lat = parseFloat(pt.getAttribute('lat'));
    const lon = parseFloat(pt.getAttribute('lon'));
    if (isNaN(lat) || isNaN(lon)) continue;

    const eleEl = pt.querySelector('ele');
    const ele = eleEl ? parseFloat(eleEl.textContent) : null;

    const timeEl = pt.querySelector('time');
    const timeMs = timeEl ? Date.parse(timeEl.textContent.trim()) : null;

    const hr = extractHeartRate(pt);

    rawPoints.push({
      lat,
      lon,
      ele: isNaN(ele) ? null : ele,
      timeMs: isNaN(timeMs) ? null : timeMs,
      hr
    });
  }

  if (rawPoints.length < 2) {
    throw new Error('Fewer than 2 valid GPS coordinates found.');
  }

  // Apply 3-point moving average smoothing to elevation to suppress GPS altitude noise
  const smoothedEle = rawPoints.map((p, idx, arr) => {
    if (p.ele === null) return null;
    let sum = p.ele;
    let count = 1;
    if (idx > 0 && arr[idx - 1].ele !== null) { sum += arr[idx - 1].ele; count++; }
    if (idx < arr.length - 1 && arr[idx + 1].ele !== null) { sum += arr[idx + 1].ele; count++; }
    return sum / count;
  });

  const points = [];
  let cumDist2D = 0;
  let cumDist3D = 0;
  let cumMovingSec = 0;
  let cumElapsedSec = 0;
  let eleGain = 0;
  let eleLoss = 0;
  let hrSum = 0;
  let hrCount = 0;
  let hrMax = 0;

  // Auto-pause threshold: speed < 0.8 m/s or timestamp gap > 10s with minimal displacement
  const MIN_MOVING_SPEED_MPS = 0.8;
  const MAX_CONTINUOUS_GAP_SEC = 10;
  const ELE_DEADBAND_M = 0.6;
  let lastSignificantEle = smoothedEle[0];

  for (let i = 0; i < rawPoints.length; i++) {
    const curr = rawPoints[i];
    const ele = smoothedEle[i];
    let segDist2D = 0;
    let segDist3D = 0;
    let segElapsedSec = 0;
    let segMovingSec = 0;
    let instSpeedMps = 0;

    if (i > 0) {
      const prev = rawPoints[i - 1];
      segDist2D = haversineMeters(prev.lat, prev.lon, curr.lat, curr.lon);

      const prevEle = smoothedEle[i - 1];
      const dEle = (ele !== null && prevEle !== null) ? (ele - prevEle) : 0;
      segDist3D = Math.sqrt(segDist2D * segDist2D + dEle * dEle);

      if (curr.timeMs !== null && prev.timeMs !== null && curr.timeMs >= prev.timeMs) {
        segElapsedSec = (curr.timeMs - prev.timeMs) / 1000;
      }

      if (segElapsedSec > 0) {
        instSpeedMps = segDist2D / segElapsedSec;
        // Count segment as moving time if speed >= 0.8 m/s and not a long pause gap
        if (instSpeedMps >= MIN_MOVING_SPEED_MPS && segElapsedSec <= MAX_CONTINUOUS_GAP_SEC * 3) {
          segMovingSec = segElapsedSec;
        } else if (segElapsedSec > MAX_CONTINUOUS_GAP_SEC && instSpeedMps >= 1.2) {
          // Long recording interval while still actively running
          segMovingSec = segElapsedSec;
        }
      }

      if (ele !== null && lastSignificantEle !== null) {
        const diff = ele - lastSignificantEle;
        if (diff >= ELE_DEADBAND_M) {
          eleGain += diff;
          lastSignificantEle = ele;
        } else if (diff <= -ELE_DEADBAND_M) {
          eleLoss += Math.abs(diff);
          lastSignificantEle = ele;
        }
      }
    }

    cumDist2D += segDist2D;
    cumDist3D += segDist3D;
    cumElapsedSec += segElapsedSec;
    cumMovingSec += segMovingSec;

    if (curr.hr !== null) {
      hrSum += curr.hr;
      hrCount++;
      if (curr.hr > hrMax) hrMax = curr.hr;
    }

    points.push({
      index: i,
      lat: curr.lat,
      lon: curr.lon,
      ele,
      timeMs: curr.timeMs,
      hr: curr.hr,
      cumDist: cumDist2D,
      cumDist3D,
      cumMovingSec,
      cumElapsedSec,
      segDist: segDist2D,
      segMovingSec,
      segElapsedSec,
      speedMps: instSpeedMps
    });
  }

  const hasTimestamps = points.some((p) => p.timeMs !== null) && cumElapsedSec > 0;
  const hasElevation = points.some((p) => p.ele !== null);
  const hasHeartRate = hrCount > 0;

  // Fallback if moving time is zero (e.g., slow recovery walk)
  if (cumMovingSec === 0 && cumElapsedSec > 0) {
    cumMovingSec = cumElapsedSec;
  }

  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: activityName,
    fileName,
    startTimeMs: points[0].timeMs,
    points,
    totalDist2D: cumDist2D,
    totalDist3D: cumDist3D,
    totalMovingSec: cumMovingSec,
    totalElapsedSec: cumElapsedSec,
    eleGain,
    eleLoss,
    avgHr: hasHeartRate ? Math.round(hrSum / hrCount) : null,
    maxHr: hasHeartRate ? Math.round(hrMax) : null,
    hasTimestamps,
    hasElevation,
    hasHeartRate
  };
}

/**
 * =========================================================================
 * 4. LINEAR-INTERPOLATED SPLIT CALCULATOR
 * =========================================================================
 */
function calculateSplits(activity, stepMeters = 1000, useMovingTime = true) {
  const pts = activity.points;
  if (!pts || pts.length < 2) return [];

  const splits = [];
  let nextTargetDist = stepMeters;
  let splitStartDist = 0;
  let splitStartTime = 0;
  let splitStartEle = pts[0].ele;
  let splitStartPtIdx = 0;

  function computeSplitMetrics(startIdx, endIdx, startEleInterp, endEleInterp) {
    let hrWeightedSum = 0;
    let hrWeightTotal = 0;
    let gain = 0;
    let loss = 0;

    let prevEle = startEleInterp;
    for (let k = startIdx; k <= endIdx; k++) {
      const p = pts[k];
      if (p.hr !== null) {
        const w = p.segDist > 0 ? p.segDist : 1;
        hrWeightedSum += p.hr * w;
        hrWeightTotal += w;
      }
      if (k > startIdx && p.ele !== null && prevEle !== null) {
        const d = p.ele - prevEle;
        if (d > 0) gain += d;
        else loss += Math.abs(d);
        prevEle = p.ele;
      }
    }
    if (endEleInterp !== null && prevEle !== null) {
      const d = endEleInterp - prevEle;
      if (d > 0) gain += d;
      else loss += Math.abs(d);
    }

    return {
      avgHr: hrWeightTotal > 0 ? Math.round(hrWeightedSum / hrWeightTotal) : null,
      eleGain: Math.round(gain),
      eleLoss: Math.round(loss)
    };
  }

  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];

    while (curr.cumDist >= nextTargetDist && nextTargetDist <= activity.totalDist2D + 0.01) {
      const segLen = curr.cumDist - prev.cumDist;
      const ratio = segLen > 0 ? (nextTargetDist - prev.cumDist) / segLen : 0;

      const prevTime = useMovingTime ? prev.cumMovingSec : prev.cumElapsedSec;
      const currTime = useMovingTime ? curr.cumMovingSec : curr.cumElapsedSec;
      const interpTime = prevTime + ratio * (currTime - prevTime);

      const interpEle = (prev.ele !== null && curr.ele !== null)
        ? prev.ele + ratio * (curr.ele - prev.ele)
        : (curr.ele ?? prev.ele);

      const splitDist = nextTargetDist - splitStartDist;
      const splitDurationSec = Math.max(0, interpTime - splitStartTime);
      const paceSecPerKm = splitDist > 0 ? (splitDurationSec / (splitDist / 1000)) : 0;

      const metrics = computeSplitMetrics(splitStartPtIdx, i - 1, splitStartEle, interpEle);

      splits.push({
        number: splits.length + 1,
        isPartial: false,
        startDist: splitStartDist,
        endDist: nextTargetDist,
        distanceM: splitDist,
        durationSec: splitDurationSec,
        cumulativeSec: interpTime,
        paceSecPerKm,
        eleGain: metrics.eleGain,
        eleLoss: metrics.eleLoss,
        avgHr: metrics.avgHr,
        startPtIdx: splitStartPtIdx,
        endPtIdx: i
      });

      splitStartDist = nextTargetDist;
      splitStartTime = interpTime;
      splitStartEle = interpEle;
      splitStartPtIdx = i;
      nextTargetDist += stepMeters;
    }
  }

  // Final partial split (e.g., remaining 0.42 km of a 6.42 km run)
  const lastPt = pts[pts.length - 1];
  const remainingDist = lastPt.cumDist - splitStartDist;
  if (remainingDist >= 5) {
    const finalTime = useMovingTime ? lastPt.cumMovingSec : lastPt.cumElapsedSec;
    const splitDurationSec = Math.max(0, finalTime - splitStartTime);
    const paceSecPerKm = remainingDist > 0 ? (splitDurationSec / (remainingDist / 1000)) : 0;
    const metrics = computeSplitMetrics(splitStartPtIdx, pts.length - 1, splitStartEle, lastPt.ele);

    splits.push({
      number: splits.length + 1,
      isPartial: true,
      startDist: splitStartDist,
      endDist: lastPt.cumDist,
      distanceM: remainingDist,
      durationSec: splitDurationSec,
      cumulativeSec: finalTime,
      paceSecPerKm,
      eleGain: metrics.eleGain,
      eleLoss: metrics.eleLoss,
      avgHr: metrics.avgHr,
      startPtIdx: splitStartPtIdx,
      endPtIdx: pts.length - 1
    });
  }

  return splits;
}

/**
 * =========================================================================
 * 5. FORMATTING UTILITIES
 * =========================================================================
 */
function formatPace(secPerKm) {
  if (!secPerKm || !isFinite(secPerKm) || secPerKm <= 0 || secPerKm > 3600) return '--:--';
  const totalSec = Math.round(secPerKm);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatDuration(totalSeconds) {
  if (!totalSeconds || !isFinite(totalSeconds) || totalSeconds < 0) return '00:00';
  const s = Math.round(totalSeconds);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

function formatDateEN(ms) {
  if (!ms) return 'Timestamp unavailable';
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toUTCString();
  }
}

/**
 * =========================================================================
 * 6. DASHBOARD RENDERING (KPI CARDS & KILOMETER SPLITS TABLE)
 * =========================================================================
 */
function renderDashboard() {
  const activity = state.activities[state.activeIndex];
  if (!activity) return;

  document.getElementById('empty-state').classList.add('hidden');
  document.getElementById('dashboard').classList.remove('hidden');
  document.getElementById('upload-btn-label').textContent = 'Upload New GPX';

  // Populate multi-activity switcher if more than one file is loaded
  const selector = document.getElementById('activity-selector');
  if (state.activities.length > 1) {
    selector.classList.remove('hidden');
    selector.innerHTML = state.activities
      .map((act, idx) => `<option value="${idx}" ${idx === state.activeIndex ? 'selected' : ''}>${act.name} (${(act.totalDist2D / 1000).toFixed(2)} km)</option>`)
      .join('');
  } else {
    selector.classList.add('hidden');
  }

  // Header Metadata
  document.getElementById('activity-title').textContent = activity.name;
  document.getElementById('meta-date').textContent = formatDateEN(activity.startTimeMs);
  document.getElementById('meta-points').textContent = `• ${activity.points.length.toLocaleString()} trackpoints`;

  // Calculate Splits for active interval & time mode
  const splits = calculateSplits(activity, state.splitStepMeters, state.useMovingTime);
  const kmSplits = state.splitStepMeters === 1000
    ? splits
    : calculateSplits(activity, 1000, state.useMovingTime);

  // Update Summary KPI Cards
  const distKm = activity.totalDist2D / 1000;
  const dist3DKm = activity.totalDist3D / 1000;
  const activeDuration = state.useMovingTime ? activity.totalMovingSec : activity.totalElapsedSec;
  const avgPaceSec = (activity.hasTimestamps && distKm > 0) ? (activeDuration / distKm) : 0;
  const avgSpeedKmh = (activity.hasTimestamps && activeDuration > 0) ? (distKm / (activeDuration / 3600)) : 0;

  document.getElementById('kpi-distance').innerHTML = `${distKm.toFixed(2)} <span class="text-sm font-semibold text-slate-400">km</span>`;
  document.getElementById('kpi-distance-sub').textContent = `3D Distance: ${dist3DKm.toFixed(2)} km`;

  document.getElementById('kpi-time-label').textContent = state.useMovingTime ? 'Moving Time' : 'Elapsed Time';
  document.getElementById('kpi-time').textContent = activity.hasTimestamps ? formatDuration(activeDuration) : '--:--';
  document.getElementById('kpi-time-sub').textContent = state.useMovingTime
    ? `Elapsed: ${formatDuration(activity.totalElapsedSec)}`
    : `Moving: ${formatDuration(activity.totalMovingSec)}`;

  document.getElementById('kpi-pace').innerHTML = `${formatPace(avgPaceSec)} <span class="text-sm font-semibold text-slate-400">/km</span>`;
  document.getElementById('kpi-speed').textContent = `${avgSpeedKmh.toFixed(1)} km/h`;

  document.getElementById('kpi-hr').innerHTML = activity.avgHr
    ? `${activity.avgHr} <span class="text-sm font-semibold text-slate-400">bpm</span>`
    : `-- <span class="text-sm font-semibold text-slate-400">bpm</span>`;
  document.getElementById('kpi-hr-max').textContent = activity.maxHr ? `Max HR: ${activity.maxHr} bpm` : 'No HR telemetry';

  document.getElementById('kpi-ele-gain').innerHTML = activity.hasElevation
    ? `+${Math.round(activity.eleGain)} <span class="text-sm font-semibold text-slate-400">m</span>`
    : `-- <span class="text-sm font-semibold text-slate-400">m</span>`;
  document.getElementById('kpi-ele-loss').textContent = activity.hasElevation
    ? `Loss: -${Math.round(activity.eleLoss)} m`
    : 'No elevation data';

  // Best 1km Split KPI
  const eligibleKmSplits = kmSplits.filter((s) => s.paceSecPerKm > 0 && (!s.isPartial || kmSplits.length === 1));
  if (eligibleKmSplits.length > 0) {
    const bestKm = eligibleKmSplits.reduce((min, s) => (s.paceSecPerKm < min.paceSecPerKm ? s : min), eligibleKmSplits[0]);
    document.getElementById('kpi-best-split').innerHTML = `${formatPace(bestKm.paceSecPerKm)} <span class="text-sm font-semibold text-slate-400">/km</span>`;
    document.getElementById('kpi-best-split-num').textContent = `KM #${bestKm.number} (${(bestKm.distanceM / 1000).toFixed(2)} km)`;
  } else {
    document.getElementById('kpi-best-split').innerHTML = `--:-- <span class="text-sm font-semibold text-slate-400">/km</span>`;
    document.getElementById('kpi-best-split-num').textContent = 'No splits';
  }

  renderSplitsTable(splits, activity);
  drawTelemetryChart(activity);
  drawRouteCanvas(activity, splits);
}

function renderSplitsTable(splits, activity) {
  const tbody = document.getElementById('splits-table-body');
  document.getElementById('splits-count-badge').textContent = `${splits.length} splits`;

  if (splits.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="py-8 text-center text-slate-400">No split data available for this file.</td></tr>`;
    return;
  }

  const fullSplits = splits.filter((s) => s.paceSecPerKm > 0 && !s.isPartial);
  const referenceSplits = fullSplits.length > 0 ? fullSplits : splits.filter((s) => s.paceSecPerKm > 0);
  const validPaces = referenceSplits.map((s) => s.paceSecPerKm);
  const fastestPace = validPaces.length ? Math.min(...validPaces) : 0;
  const slowestPace = validPaces.length ? Math.max(...validPaces) : 0;

  tbody.innerHTML = splits.map((s, idx) => {
    const isFastest = validPaces.length > 1 && s.paceSecPerKm === fastestPace && (!s.isPartial || fullSplits.length === 0);
    const isSlowest = validPaces.length > 1 && s.paceSecPerKm === slowestPace && (!s.isPartial || fullSplits.length === 0);
    const isSelected = state.highlightedSplitIdx === idx;

    // Faster pace (lower seconds/km) yields a wider bar
    let barPct = 65;
    if (s.paceSecPerKm > 0 && slowestPace > fastestPace) {
      const normalized = (slowestPace - s.paceSecPerKm) / (slowestPace - fastestPace);
      barPct = Math.round(Math.max(20, Math.min(100, 35 + normalized * 65)));
    }

    let barColor = 'bg-sky-500';
    let badgeHtml = '';
    if (isFastest) {
      barColor = 'bg-emerald-500';
      badgeHtml = `<span class="ml-1.5 px-1.5 py-0.5 text-[10px] font-bold rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">FASTEST</span>`;
    } else if (isSlowest) {
      barColor = 'bg-rose-500';
      badgeHtml = `<span class="ml-1.5 px-1.5 py-0.5 text-[10px] font-bold rounded bg-rose-500/15 text-rose-600 dark:text-rose-400">SLOWEST</span>`;
    }

    const eleText = activity.hasElevation
      ? `<span class="text-emerald-600 dark:text-emerald-400">+${s.eleGain}m</span> <span class="text-slate-400">/</span> <span class="text-rose-500">-${s.eleLoss}m</span>`
      : `<span class="text-slate-400">--</span>`;

    const hrText = s.avgHr
      ? `<span class="font-semibold text-rose-600 dark:text-rose-400">${s.avgHr}</span> <span class="text-[11px] text-slate-400">bpm</span>`
      : `<span class="text-slate-400">--</span>`;

    return `
          <tr data-split-idx="${idx}" class="split-row cursor-pointer transition-colors ${isSelected ? 'bg-orange-500/10 dark:bg-orange-500/15' : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'}">
            <td class="py-3 px-4 whitespace-nowrap">
              <span class="font-bold text-slate-900 dark:text-white">#${s.number}</span>
              <span class="text-xs font-mono text-slate-500 dark:text-slate-400 ml-1">(${(s.distanceM / 1000).toFixed(2)} km)</span>
              ${s.isPartial ? '<span class="ml-1 px-1.5 py-0.5 text-[10px] rounded bg-slate-200/70 dark:bg-slate-800 text-slate-500">Partial</span>' : ''}
            </td>
            <td class="py-3 px-4 font-mono text-xs sm:text-sm text-slate-700 dark:text-slate-200 whitespace-nowrap">
              ${activity.hasTimestamps ? formatDuration(s.durationSec) : '--:--'}
            </td>
            <td class="py-3 px-4 font-mono font-bold text-slate-900 dark:text-white whitespace-nowrap">
              ${formatPace(s.paceSecPerKm)} ${badgeHtml}
            </td>
            <td class="py-3 px-4">
              <div class="w-full h-2.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                <div class="h-full ${barColor} rounded-full transition-all duration-500" style="width: ${s.paceSecPerKm > 0 ? barPct : 0}%"></div>
              </div>
            </td>
            <td class="py-3 px-4 text-right font-mono text-xs whitespace-nowrap">
              ${eleText}
            </td>
            <td class="py-3 px-4 text-right font-mono text-xs sm:text-sm whitespace-nowrap">
              ${hrText}
            </td>
            <td class="py-3 px-4 text-right font-mono text-xs sm:text-sm text-slate-500 dark:text-slate-400 whitespace-nowrap">
              ${activity.hasTimestamps ? formatDuration(s.cumulativeSec) : '--:--'}
            </td>
          </tr>
        `;
  }).join('');

  tbody.querySelectorAll('.split-row').forEach((row) => {
    row.addEventListener('click', () => {
      const idx = parseInt(row.getAttribute('data-split-idx'), 10);
      toggleSplitHighlight(idx);
    });
  });
}

function toggleSplitHighlight(idx) {
  const activity = state.activities[state.activeIndex];
  if (!activity) return;
  state.highlightedSplitIdx = state.highlightedSplitIdx === idx ? null : idx;
  const resetBtn = document.getElementById('btn-reset-map-highlight');
  if (state.highlightedSplitIdx !== null) {
    resetBtn.classList.remove('hidden');
  } else {
    resetBtn.classList.add('hidden');
  }
  const splits = calculateSplits(activity, state.splitStepMeters, state.useMovingTime);
  renderSplitsTable(splits, activity);
  drawRouteCanvas(activity, splits);
}

/**
 * =========================================================================
 * 7. PURE HTML5 CANVAS RESPONSIVE TELEMETRY CHART (ZERO EXTERNAL CDN DEPS)
 * =========================================================================
 */
function buildChartSamples(activity) {
  const pts = activity.points;
  const maxSamples = Math.min(200, pts.length);
  const step = Math.max(1, Math.floor(pts.length / maxSamples));
  const windowRadius = Math.max(2, Math.floor(step * 1.5));
  const samples = [];

  for (let i = 0; i < pts.length; i += step) {
    const p = pts[i];
    const startIdx = Math.max(0, i - windowRadius);
    const endIdx = Math.min(pts.length - 1, i + windowRadius);
    const dDist = pts[endIdx].cumDist - pts[startIdx].cumDist;
    const dTime = state.useMovingTime
      ? (pts[endIdx].cumMovingSec - pts[startIdx].cumMovingSec)
      : (pts[endIdx].cumElapsedSec - pts[startIdx].cumElapsedSec);

    let paceSec = null;
    if (activity.hasTimestamps && dDist > 5 && dTime > 0) {
      const secPerKm = dTime / (dDist / 1000);
      if (secPerKm >= 120 && secPerKm <= 900) {
        paceSec = secPerKm;
      }
    }

    samples.push({
      distKm: p.cumDist / 1000,
      paceSec,
      hr: p.hr,
      ele: p.ele
    });
  }
  return samples;
}

function drawTelemetryChart(activity) {
  const canvas = document.getElementById('telemetry-canvas');
  if (!canvas || !activity) return;

  const parent = canvas.parentElement;
  const dpr = window.devicePixelRatio || 1;
  const style = getComputedStyle(parent);
  const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const width = Math.max(280, Math.floor(parent.clientWidth - padX));
  const height = Math.max(260, Math.floor(parent.clientHeight - padY));

  const targetW = Math.round(width * dpr);
  const targetH = Math.round(height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const isDark = document.documentElement.classList.contains('dark');
  const samples = buildChartSamples(activity);
  state.chartSamples = samples;
  if (samples.length < 2) return;

  const padLeft = 48;
  const padRight = 44;
  const padTop = 20;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxDist = Math.max(0.01, samples[samples.length - 1].distKm);
  const xForDist = (d) => padLeft + (d / maxDist) * plotW;

  // Draw horizontal grid & X-axis distance ticks
  ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(15, 23, 42, 0.08)';
  ctx.lineWidth = 1;
  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.fillStyle = isDark ? '#94a3b8' : '#64748b';

  const gridRows = 4;
  for (let r = 0; r <= gridRows; r++) {
    const y = padTop + (r / gridRows) * plotH;
    ctx.beginPath();
    ctx.moveTo(padLeft, y);
    ctx.lineTo(padLeft + plotW, y);
    ctx.stroke();
  }

  const xTicks = 5;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let t = 0; t <= xTicks; t++) {
    const d = (t / xTicks) * maxDist;
    const x = xForDist(d);
    ctx.fillText(`${d.toFixed(1)}k`, x, padTop + plotH + 8);
  }

  // 1. Elevation Area Overlay (Emerald)
  const validEles = samples.map((s) => s.ele).filter((v) => v !== null);
  if (state.seriesVisibility.ele && validEles.length > 1) {
    const minEle = Math.min(...validEles);
    const maxEle = Math.max(...validEles);
    const eleSpan = Math.max(5, maxEle - minEle);
    const yForEle = (e) => padTop + plotH - ((e - minEle) / eleSpan) * (plotH * 0.82);

    ctx.beginPath();
    let started = false;
    let firstX = padLeft;
    let lastX = padLeft;
    samples.forEach((s) => {
      if (s.ele === null) return;
      const x = xForDist(s.distKm);
      const y = yForEle(s.ele);
      if (!started) {
        ctx.moveTo(x, padTop + plotH);
        ctx.lineTo(x, y);
        firstX = x;
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
      lastX = x;
    });
    if (started) {
      ctx.lineTo(lastX, padTop + plotH);
      ctx.closePath();
      ctx.fillStyle = 'rgba(16, 185, 129, 0.16)';
      ctx.fill();

      // Elevation top stroke
      ctx.beginPath();
      let strokeStarted = false;
      samples.forEach((s) => {
        if (s.ele === null) return;
        const x = xForDist(s.distKm);
        const y = yForEle(s.ele);
        if (!strokeStarted) { ctx.moveTo(x, y); strokeStarted = true; }
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
  }

  // 2. Pace Line Overlay (Sky Blue - Inverted so faster pace is higher)
  const validPaces = samples.map((s) => s.paceSec).filter((v) => v !== null);
  if (state.seriesVisibility.pace && validPaces.length > 1) {
    const minPace = Math.min(...validPaces); // Fastest
    const maxPace = Math.max(...validPaces); // Slowest
    const pacePad = Math.max(15, (maxPace - minPace) * 0.15);
    const topPace = Math.max(60, minPace - pacePad);
    const botPace = maxPace + pacePad;
    const yForPace = (p) => padTop + ((p - topPace) / (botPace - topPace)) * plotH;

    // Left Y-Axis Pace labels
    ctx.fillStyle = '#0ea5e9';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let r = 0; r <= gridRows; r++) {
      const pVal = topPace + (r / gridRows) * (botPace - topPace);
      const y = padTop + (r / gridRows) * plotH;
      ctx.fillText(formatPace(pVal), padLeft - 6, y);
    }

    ctx.beginPath();
    let started = false;
    samples.forEach((s) => {
      if (s.paceSec === null) return;
      const x = xForDist(s.distKm);
      const y = yForPace(s.paceSec);
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#0ea5e9';
    ctx.lineWidth = 2.2;
    ctx.stroke();
  }

  // 3. Heart Rate Line Overlay (Rose Red)
  const validHrs = samples.map((s) => s.hr).filter((v) => v !== null);
  if (state.seriesVisibility.hr && validHrs.length > 1) {
    const minHr = Math.max(40, Math.min(...validHrs) - 8);
    const maxHr = Math.min(230, Math.max(...validHrs) + 8);
    const hrSpan = Math.max(10, maxHr - minHr);
    const yForHr = (h) => padTop + plotH - ((h - minHr) / hrSpan) * plotH;

    // Right Y-Axis HR labels
    ctx.fillStyle = '#f43f5e';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let r = 0; r <= gridRows; r++) {
      const hVal = Math.round(maxHr - (r / gridRows) * hrSpan);
      const y = padTop + (r / gridRows) * plotH;
      ctx.fillText(`${hVal}`, padLeft + plotW + 6, y);
    }

    ctx.beginPath();
    let started = false;
    samples.forEach((s) => {
      if (s.hr === null) return;
      const x = xForDist(s.distKm);
      const y = yForHr(s.hr);
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 2.2;
    ctx.stroke();
  }

  // 4. Vertical Crosshair when Hovering
  if (state.chartHoverIdx !== null && samples[state.chartHoverIdx]) {
    const hs = samples[state.chartHoverIdx];
    const hx = xForDist(hs.distKm);
    ctx.beginPath();
    ctx.moveTo(hx, padTop);
    ctx.lineTo(hx, padTop + plotH);
    ctx.strokeStyle = isDark ? 'rgba(248, 250, 252, 0.45)' : 'rgba(15, 23, 42, 0.35)';
    ctx.lineWidth = 1.2;
    ctx.setLineDash([4, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

// Telemetry Chart Hover & Touch Scrubbing
(function setupTelemetryChartInteraction() {
  const canvas = document.getElementById('telemetry-canvas');
  const tooltip = document.getElementById('chart-tooltip');

  function inspectAt(clientX) {
    const samples = state.chartSamples;
    if (!samples || samples.length < 2) return;
    const rect = canvas.getBoundingClientRect();
    const padLeft = 48;
    const padRight = 44;
    const plotW = Math.max(10, rect.width - padLeft - padRight);
    const relX = Math.max(0, Math.min(plotW, clientX - rect.left - padLeft));
    const ratio = relX / plotW;
    const idx = Math.min(samples.length - 1, Math.max(0, Math.round(ratio * (samples.length - 1))));

    state.chartHoverIdx = idx;
    const s = samples[idx];

    const rows = [`<div class="font-bold text-orange-400">Distance: ${s.distKm.toFixed(2)} km</div>`];
    if (state.seriesVisibility.pace && s.paceSec !== null) {
      rows.push(`<div class="text-sky-400">Pace: ${formatPace(s.paceSec)} /km</div>`);
    }
    if (state.seriesVisibility.hr && s.hr !== null) {
      rows.push(`<div class="text-rose-400">Heart Rate: ${Math.round(s.hr)} bpm</div>`);
    }
    if (state.seriesVisibility.ele && s.ele !== null) {
      rows.push(`<div class="text-emerald-400">Elevation: ${Math.round(s.ele)} m</div>`);
    }

    tooltip.innerHTML = rows.join('');
    tooltip.classList.remove('hidden');

    const activity = state.activities[state.activeIndex];
    if (activity) drawTelemetryChart(activity);
  }

  canvas.addEventListener('mousemove', (e) => inspectAt(e.clientX));
  canvas.addEventListener('touchmove', (e) => {
    if (e.touches.length > 0) inspectAt(e.touches[0].clientX);
  }, { passive: true });

  canvas.addEventListener('mouseleave', () => {
    state.chartHoverIdx = null;
    tooltip.classList.add('hidden');
    const activity = state.activities[state.activeIndex];
    if (activity) drawTelemetryChart(activity);
  });
})();

/**
 * =========================================================================
 * 8. INTERACTIVE 2D GPS ROUTE MAP (PACE/ELEVATION COLORED + CLICKABLE KM PINS)
 * =========================================================================
 */
function interpolateColor(ratio, mode) {
  const t = Math.max(0, Math.min(1, ratio));
  if (mode === 'elevation') {
    // Emerald (#10b981) -> Amber (#f59e0b) -> Rose (#f43f5e)
    const r = Math.round(16 + t * (244 - 16));
    const g = Math.round(185 + t * (63 - 185));
    const b = Math.round(129 + t * (94 - 129));
    return `rgb(${r}, ${g}, ${b})`;
  }
  // Pace mode: Fast = Emerald (#10b981), Moderate = Orange (#f97316), Slow = Rose (#f43f5e)
  const r = Math.round(16 + t * (244 - 16));
  const g = Math.round(185 - t * 120);
  const b = Math.round(129 - t * 40);
  return `rgb(${r}, ${g}, ${b})`;
}

function drawRouteCanvas(activity, splits) {
  const canvas = document.getElementById('route-canvas');
  if (!canvas || !activity) return;

  const parent = canvas.parentElement;
  const dpr = window.devicePixelRatio || 1;
  const style = getComputedStyle(parent);
  const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const width = Math.max(260, Math.floor(parent.clientWidth - padX));
  const height = Math.max(300, Math.floor(parent.clientHeight - padY));

  const targetW = Math.round(width * dpr);
  const targetH = Math.round(height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const isDark = document.documentElement.classList.contains('dark');
  const pts = activity.points;

  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  let minEle = Infinity, maxEle = -Infinity;
  for (const p of pts) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;
    if (p.ele !== null) {
      if (p.ele < minEle) minEle = p.ele;
      if (p.ele > maxEle) maxEle = p.ele;
    }
  }

  const midLatRad = ((minLat + maxLat) / 2) * (Math.PI / 180);
  const lonScale = Math.cos(midLatRad);

  const spanX = Math.max(1e-6, (maxLon - minLon) * lonScale);
  const spanY = Math.max(1e-6, maxLat - minLat);

  const pad = 38;
  const drawW = width - pad * 2;
  const drawH = height - pad * 2 - 24;
  const scale = Math.min(drawW / spanX, drawH / spanY);

  const offsetX = pad + (drawW - spanX * scale) / 2;
  const offsetY = pad + (drawH - spanY * scale) / 2;

  const project = (lat, lon) => ({
    x: offsetX + (lon - minLon) * lonScale * scale,
    y: offsetY + (maxLat - lat) * scale
  });

  // Subtle map grid lines
  ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.08)' : 'rgba(15, 23, 42, 0.06)';
  ctx.lineWidth = 1;
  for (let gx = 36; gx < width; gx += 48) {
    ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, height); ctx.stroke();
  }
  for (let gy = 36; gy < height; gy += 48) {
    ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(width, gy); ctx.stroke();
  }

  // Draw colored route segments (by Pace or Elevation)
  const validSpeeds = pts.map((p) => p.speedMps).filter((v) => v > 0.8 && v < 9);
  const minSpd = validSpeeds.length ? Math.min(...validSpeeds) : 1.5;
  const maxSpd = validSpeeds.length ? Math.max(...validSpeeds) : 4.5;
  const spdSpan = Math.max(0.2, maxSpd - minSpd);
  const eleSpan = Math.max(2, maxEle - minEle);

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (state.highlightedSplitIdx !== null) {
    // Dim base polyline when a specific split segment is highlighted
    ctx.beginPath();
    pts.forEach((p, idx) => {
      const { x, y } = project(p.lat, p.lon);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.28)' : 'rgba(100, 116, 139, 0.28)';
    ctx.stroke();

    // Draw highlighted split segment in bright cyan
    const sp = splits[state.highlightedSplitIdx];
    if (sp) {
      ctx.beginPath();
      for (let i = sp.startPtIdx; i <= sp.endPtIdx; i++) {
        const { x, y } = project(pts[i].lat, pts[i].lon);
        if (i === sp.startPtIdx) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.lineWidth = 6.5;
      ctx.strokeStyle = '#38bdf8';
      ctx.stroke();
    }
  } else {
    // Draw multi-segment gradient colored by Pace or Elevation
    ctx.lineWidth = 4.5;
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1];
      const curr = pts[i];
      const c1 = project(prev.lat, prev.lon);
      const c2 = project(curr.lat, curr.lon);

      let ratio = 0.5;
      if (state.mapColorMode === 'elevation' && curr.ele !== null && isFinite(minEle)) {
        ratio = (curr.ele - minEle) / eleSpan;
      } else if (curr.speedMps > 0.8) {
        // Faster speed -> lower ratio (green), slower speed -> higher ratio (orange/red)
        ratio = 1 - ((curr.speedMps - minSpd) / spdSpan);
      }

      ctx.beginPath();
      ctx.moveTo(c1.x, c1.y);
      ctx.lineTo(c2.x, c2.y);
      ctx.strokeStyle = interpolateColor(ratio, state.mapColorMode);
      ctx.stroke();
    }
  }

  // Draw Clickable KM Milestone Markers
  const milestonePins = [];
  ctx.font = 'bold 10px Inter, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  splits.forEach((sp, splitIdx) => {
    if (sp.isPartial) return;
    const markerPt = pts[sp.endPtIdx];
    if (!markerPt) return;
    const { x, y } = project(markerPt.lat, markerPt.lon);
    milestonePins.push({ x, y, splitIdx, number: sp.number });

    const isSelected = state.highlightedSplitIdx === splitIdx;
    ctx.beginPath();
    ctx.arc(x, y, isSelected ? 10 : 8.5, 0, Math.PI * 2);
    ctx.fillStyle = isSelected ? '#38bdf8' : (isDark ? '#0f172a' : '#ffffff');
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = isSelected ? '#ffffff' : '#f97316';
    ctx.stroke();

    ctx.fillStyle = isSelected ? '#0f172a' : (isDark ? '#f8fafc' : '#0f172a');
    ctx.fillText(String(sp.number), x, y + 0.5);
  });

  state.mapTransform = { project, pts, milestonePins };

  // Draw Start Marker (Green) & Finish Marker (Red)
  const startCoord = project(pts[0].lat, pts[0].lon);
  const endCoord = project(pts[pts.length - 1].lat, pts[pts.length - 1].lon);

  ctx.beginPath();
  ctx.arc(endCoord.x, endCoord.y, 6.5, 0, Math.PI * 2);
  ctx.fillStyle = '#f43f5e';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(startCoord.x, startCoord.y, 6.5, 0, Math.PI * 2);
  ctx.fillStyle = '#10b981';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();

  // Hover Inspection Pin
  if (state.hoverPointIndex !== null && pts[state.hoverPointIndex]) {
    const hp = pts[state.hoverPointIndex];
    const { x, y } = project(hp.lat, hp.lon);
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, Math.PI * 2);
    ctx.fillStyle = '#38bdf8';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  }
}

// Route Map Hover & Clickable KM Milestone Interaction
(function setupMapInteraction() {
  const canvas = document.getElementById('route-canvas');
  const readout = document.getElementById('map-hover-readout');

  function handlePointerMove(clientX, clientY) {
    if (!state.mapTransform || !state.activities[state.activeIndex]) return;
    const rect = canvas.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;

    const { project, pts, milestonePins } = state.mapTransform;

    // Check if hovering over a clickable KM milestone badge
    const overPin = milestonePins.some((pin) => (pin.x - mx) ** 2 + (pin.y - my) ** 2 <= 14 * 14);
    canvas.style.cursor = overPin ? 'pointer' : 'crosshair';

    let closestIdx = -1;
    let minDistSq = 28 * 28;

    for (let i = 0; i < pts.length; i++) {
      const { x, y } = project(pts[i].lat, pts[i].lon);
      const dSq = (x - mx) ** 2 + (y - my) ** 2;
      if (dSq < minDistSq) {
        minDistSq = dSq;
        closestIdx = i;
      }
    }

    if (closestIdx !== -1) {
      state.hoverPointIndex = closestIdx;
      const pt = pts[closestIdx];
      const paceSec = pt.speedMps > 0.8 ? (1000 / pt.speedMps) : 0;
      const hrPart = pt.hr ? ` • ${pt.hr} bpm` : '';
      const elePart = pt.ele !== null ? ` • ${Math.round(pt.ele)}m` : '';
      readout.textContent = `${(pt.cumDist / 1000).toFixed(2)} km • ${formatPace(paceSec)}/km${hrPart}${elePart}`;
      readout.classList.remove('hidden');

      const activity = state.activities[state.activeIndex];
      const splits = calculateSplits(activity, state.splitStepMeters, state.useMovingTime);
      drawRouteCanvas(activity, splits);
    }
  }

  canvas.addEventListener('click', (e) => {
    if (!state.mapTransform) return;
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const { milestonePins } = state.mapTransform;

    for (const pin of milestonePins) {
      if ((pin.x - mx) ** 2 + (pin.y - my) ** 2 <= 15 * 15) {
        toggleSplitHighlight(pin.splitIdx);
        const targetRow = document.querySelector(`.split-row[data-split-idx="${pin.splitIdx}"]`);
        if (targetRow) {
          targetRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        break;
      }
    }
  });

  canvas.addEventListener('mousemove', (e) => handlePointerMove(e.clientX, e.clientY));
  canvas.addEventListener('touchmove', (e) => {
    if (e.touches.length > 0) {
      handlePointerMove(e.touches[0].clientX, e.touches[0].clientY);
    }
  }, { passive: true });

  canvas.addEventListener('mouseleave', () => {
    state.hoverPointIndex = null;
    readout.classList.add('hidden');
    const activity = state.activities[state.activeIndex];
    if (activity) {
      const splits = calculateSplits(activity, state.splitStepMeters, state.useMovingTime);
      drawRouteCanvas(activity, splits);
    }
  });
})();

/**
 * =========================================================================
 * 9. CSV & MARKDOWN EXPORT UTILITIES
 * =========================================================================
 */
function exportSplitsCSV() {
  const activity = state.activities[state.activeIndex];
  if (!activity) return;
  const splits = calculateSplits(activity, state.splitStepMeters, state.useMovingTime);

  const headers = [
    'Split',
    'Distance_km',
    'Split_Time',
    'Pace_min_km',
    'Elevation_Gain_m',
    'Elevation_Loss_m',
    'Avg_HR_bpm',
    'Cumulative_Time'
  ];
  const rows = splits.map((s) => [
    s.number,
    (s.distanceM / 1000).toFixed(2),
    formatDuration(s.durationSec),
    formatPace(s.paceSecPerKm),
    s.eleGain,
    s.eleLoss,
    s.avgHr ?? '',
    formatDuration(s.cumulativeSec)
  ]);

  const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${activity.name.replace(/[^a-z0-9_-]/gi, '_')}_splits.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast('Splits CSV exported successfully!', 'success');
}

function copySplitsMarkdown() {
  const activity = state.activities[state.activeIndex];
  if (!activity) return;
  const splits = calculateSplits(activity, state.splitStepMeters, state.useMovingTime);

  const lines = [
    `### ${activity.name} (${(activity.totalDist2D / 1000).toFixed(2)} km)`,
    `| Split | Distance | Split Time | Pace (min/km) | Elev Gain/Loss | Avg HR | Cumulative Time |`,
    `| :--- | :--- | :--- | :--- | :--- | :--- | :--- |`
  ];

  splits.forEach((s) => {
    const ele = activity.hasElevation ? `+${s.eleGain}m / -${s.eleLoss}m` : '-';
    const hr = s.avgHr ? `${s.avgHr} bpm` : '-';
    lines.push(`| #${s.number} | ${(s.distanceM / 1000).toFixed(2)} km | ${formatDuration(s.durationSec)} | ${formatPace(s.paceSecPerKm)} | ${ele} | ${hr} | ${formatDuration(s.cumulativeSec)} |`);
  });

  const mdText = lines.join('\n');

  // Use document.execCommand('copy') for reliable clipboard copy inside iframes
  const textarea = document.createElement('textarea');
  textarea.value = mdText;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    document.execCommand('copy');
    showToast('Markdown splits table copied to clipboard!', 'success');
  } catch {
    showToast('Failed to copy Markdown table to clipboard.', 'error');
  }
  textarea.remove();
}

/**
 * =========================================================================
 * 10. REALISTIC SAMPLE GPX GENERATOR ("Morning Tempo Run - 6.42 km")
 * =========================================================================
 */
function generateSampleGPX() {
  const startLat = 37.7694;
  const startLon = -122.4862;
  const totalPoints = 320;
  const startTime = Date.now() - 3600 * 1000;
  let currentTime = startTime;
  let trkptsXml = '';

  for (let i = 0; i <= totalPoints; i++) {
    const t = i / totalPoints;
    const angle = t * Math.PI * 2;

    // Loop trajectory calibrated to ~6.42 km total distance
    const radiusLat = 0.0086;
    const radiusLon = 0.0114;
    const wobble = Math.sin(angle * 5) * 0.00045;
    const lat = startLat + Math.sin(angle) * (radiusLat + wobble);
    const lon = startLon + Math.cos(angle) * (radiusLon + wobble);

    // Undulating elevation profile (48m to 82m)
    const ele = (62 + Math.sin(angle * 2) * 14 + Math.cos(angle * 4) * 5).toFixed(1);

    // Progressive negative-split pacing (starts ~5:30/km, finishes ~4:45/km)
    const stepSec = Math.round(10.7 - t * 1.4 + Math.sin(angle * 3) * 0.6);
    if (i > 0) currentTime += stepSec * 1000;

    // Realistic Heart Rate curve (134 bpm aerobic warmup -> 168 bpm threshold finish)
    const hr = Math.round(134 + t * 32 + Math.sin(angle * 2) * 5);
    const isoTime = new Date(currentTime).toISOString();

    trkptsXml += `
      <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}">
        <ele>${ele}</ele>
        <time>${isoTime}</time>
        <extensions>
          <ns3:TrackPointExtension>
            <ns3:hr>${hr}</ns3:hr>
          </ns3:TrackPointExtension>
        </extensions>
      </trkpt>`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="GPX Run Analyzer Sample" xmlns="http://www.topografix.com/GPX/1/1" xmlns:ns3="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
  <trk>
    <name>Morning Tempo Run - 6.42 km</name>
    <trkseg>${trkptsXml}
    </trkseg>
  </trk>
</gpx>`;
}

/**
 * =========================================================================
 * 11. EVENT LISTENERS (UPLOAD, DRAG & DROP, CONTROLS, SERIES TOGGLES)
 * =========================================================================
 */
async function handleFiles(fileList) {
  if (!fileList || fileList.length === 0) return;

  let loadedCount = 0;
  for (const file of fileList) {
    try {
      const text = await file.text();
      const parsed = parseGPX(text, file.name);
      state.activities.push(parsed);
      state.activeIndex = state.activities.length - 1;
      loadedCount++;
    } catch (err) {
      showToast(`Error (${file.name}): ${err.message}`, 'error');
    }
  }

  if (loadedCount > 0) {
    state.highlightedSplitIdx = null;
    document.getElementById('btn-reset-map-highlight').classList.add('hidden');
    renderDashboard();
    showToast(
      loadedCount === 1
        ? `Loaded "${state.activities[state.activeIndex].name}"`
        : `Loaded ${loadedCount} GPX files successfully!`,
      'success'
    );
  }
}

document.getElementById('gpx-file-input').addEventListener('change', (e) => {
  handleFiles(e.target.files);
  e.target.value = '';
});

// Global Drag & Drop Support
const dropZone = document.getElementById('drop-zone');
['dragenter', 'dragover'].forEach((evtName) => {
  window.addEventListener(evtName, (e) => {
    e.preventDefault();
    dropZone.classList.add('border-orange-500', 'bg-orange-500/5');
  });
});

['dragleave', 'drop'].forEach((evtName) => {
  window.addEventListener(evtName, (e) => {
    e.preventDefault();
    dropZone.classList.remove('border-orange-500', 'bg-orange-500/5');
  });
});

window.addEventListener('drop', (e) => {
  if (e.dataTransfer && e.dataTransfer.files.length > 0) {
    handleFiles(e.dataTransfer.files);
  }
});

// Load Sample Run
document.getElementById('btn-load-sample').addEventListener('click', () => {
  try {
    const sampleXml = generateSampleGPX();
    const parsed = parseGPX(sampleXml, 'Morning_Tempo_Run.gpx');
    state.activities.push(parsed);
    state.activeIndex = state.activities.length - 1;
    state.highlightedSplitIdx = null;
    renderDashboard();
    showToast('Loaded sample run (6.42 km)!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Switch Active GPX File
document.getElementById('activity-selector').addEventListener('change', (e) => {
  state.activeIndex = parseInt(e.target.value, 10);
  state.highlightedSplitIdx = null;
  document.getElementById('btn-reset-map-highlight').classList.add('hidden');
  renderDashboard();
});

// Moving vs Elapsed Time Toggle
const btnMoving = document.getElementById('btn-time-moving');
const btnElapsed = document.getElementById('btn-time-elapsed');

function updateTimeModeButtons() {
  if (state.useMovingTime) {
    btnMoving.className = 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm transition';
    btnElapsed.className = 'px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition';
  } else {
    btnElapsed.className = 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm transition';
    btnMoving.className = 'px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition';
  }
}

btnMoving.addEventListener('click', () => {
  if (!state.useMovingTime) {
    state.useMovingTime = true;
    updateTimeModeButtons();
    renderDashboard();
  }
});

btnElapsed.addEventListener('click', () => {
  if (state.useMovingTime) {
    state.useMovingTime = false;
    updateTimeModeButtons();
    renderDashboard();
  }
});

// Split Interval Selector
document.getElementById('split-distance-select').addEventListener('change', (e) => {
  state.splitStepMeters = parseFloat(e.target.value);
  state.highlightedSplitIdx = null;
  document.getElementById('btn-reset-map-highlight').classList.add('hidden');
  renderDashboard();
});

// Map Route Coloring Mode Toggle (Pace vs Elevation)
document.getElementById('btn-map-color-mode').addEventListener('click', (e) => {
  state.mapColorMode = state.mapColorMode === 'pace' ? 'elevation' : 'pace';
  e.target.textContent = state.mapColorMode === 'pace' ? 'Color: Pace' : 'Color: Elevation';
  const activity = state.activities[state.activeIndex];
  if (activity) {
    const splits = calculateSplits(activity, state.splitStepMeters, state.useMovingTime);
    drawRouteCanvas(activity, splits);
  }
});

// Clear Route Map Split Highlight
document.getElementById('btn-reset-map-highlight').addEventListener('click', () => {
  state.highlightedSplitIdx = null;
  document.getElementById('btn-reset-map-highlight').classList.add('hidden');
  renderDashboard();
});

// Telemetry Chart Series Toggle Pills
function setupSeriesToggle(btnId, key, activeClasses) {
  const btn = document.getElementById(btnId);
  btn.addEventListener('click', () => {
    state.seriesVisibility[key] = !state.seriesVisibility[key];
    if (state.seriesVisibility[key]) {
      btn.className = `inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition ${activeClasses}`;
    } else {
      btn.className = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-100 dark:bg-slate-800 text-slate-400 border border-slate-200 dark:border-slate-700 opacity-60 transition';
    }
    const activity = state.activities[state.activeIndex];
    if (activity) drawTelemetryChart(activity);
  });
}

setupSeriesToggle('toggle-series-pace', 'pace', 'bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-500/30');
setupSeriesToggle('toggle-series-hr', 'hr', 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30');
setupSeriesToggle('toggle-series-ele', 'ele', 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30');

// Export Buttons
document.getElementById('btn-export-csv').addEventListener('click', exportSplitsCSV);
document.getElementById('btn-copy-md').addEventListener('click', copySplitsMarkdown);

// Dark/Light Theme Toggle
document.getElementById('btn-theme-toggle').addEventListener('click', () => {
  const htmlEl = document.documentElement;
  htmlEl.classList.toggle('dark');
  const isDark = htmlEl.classList.contains('dark');
  document.querySelector('meta[name="theme-color"]').setAttribute('content', isDark ? '#0f172a' : '#ffffff');
  if (state.activities.length > 0) {
    renderDashboard();
  }
});

// Redraw Canvases Cleanly on Viewport Resize
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const activity = state.activities[state.activeIndex];
    if (activity) {
      const splits = calculateSplits(activity, state.splitStepMeters, state.useMovingTime);
      drawRouteCanvas(activity, splits);
      drawTelemetryChart(activity);
    }
  }, 120);
});

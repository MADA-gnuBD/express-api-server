
// routes/reBalancePlanRoute.js
// 재배치 계획 (반경 기반 + Flask 예측 호출)

const express = require('express');
const axios = require('axios');
const router = express.Router();
const { isHoliday } = require('holiday-kr');
const { getForecastWeather } = require('../services/weatherService');
const fetchBikeStations = require('../services/fetchBikeStatus');

// ========================= 환경설정 =========================
const FLASK_BASE = process.env.FLASK_BASE || 'http://127.0.0.1:5050';
const PREDICT_URL = `${FLASK_BASE}/predict`;
console.log('[reBalancePlan] PREDICT_URL =', PREDICT_URL);

// 부족/과잉 판단 임계값 (기본: 부족 1대 이하, 과잉 2대 이상)
const UNDER_GAP = Number(process.env.UNDER_GAP ?? 1);
const OVER_GAP  = Number(process.env.OVER_GAP  ?? 2);

// 동시성/재시도
const CONCURRENCY = Number(process.env.PREDICT_CONCURRENCY ?? 6);
const RETRIES     = Number(process.env.PREDICT_RETRIES ?? 2);
const RETRY_DELAY = Number(process.env.PREDICT_RETRY_DELAY_MS ?? 120);

// ========================= 유틸 =========================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isFiniteNumber = (v) => Number.isFinite(v) && !Number.isNaN(v);
const normalizeId = (id) => String(id ?? '').trim().replace(/^ST-/, '');

const calculateDiscomfort = (temp, humidity) =>
  0.81 * temp + 0.01 * humidity * (0.99 * temp - 14.3) + 46.3;

const haversine = (lat1, lon1, lat2, lon2) => {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
};

const findStationById = (all, inputId) => {
  const n = normalizeId(inputId);
  return (
    all.find((s) => normalizeId(s.station_id) === n) ||
    all.find((s) => s.station_id === `ST-${n}`) ||
    null
  );
};

// 동시성 제한 map (외부 라이브러리 없이)
async function mapWithLimit(items, limit, iteratee) {
  const ret = [];
  const executing = new Set();
  for (const item of items) {
    const p = (async () => await iteratee(item))();
    ret.push(p);
    executing.add(p);
    p.finally(() => executing.delete(p));
    if (executing.size >= limit) {
      await Promise.race(executing);
    }
  }
  return Promise.allSettled(ret);
}

// 재시도 래퍼
async function withRetry(fn, { retries = RETRIES, delayMs = RETRY_DELAY } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < retries) await sleep(delayMs);
    }
  }
  throw lastErr;
}

// ========================= 핸들러 =========================
async function handleRebalance(req, res) {
  const startedAt = Date.now();
  const body = req.body || {};
  const { station_id, lat, lng } = body;
  const minutes = Number(body.minutes ?? 60);
  const radius = Number(body.radius ?? 1000);

  console.log('🔹 reBalancePlan req:', body);

  try {
    // 입력 검증
    if (!station_id && !(isFiniteNumber(lat) && isFiniteNumber(lng))) {
      return res.status(400).json({ error: 'station_id 또는 lat/lng가 필요합니다.' });
    }

    // 실시간 정류소 전체
    const allStations = await fetchBikeStations();

    // 중심 좌표 결정
    let centerLat, centerLon;
    if (station_id) {
      const base = findStationById(allStations, station_id);
      if (!base) {
        return res.status(404).json({ error: '정류소 정보 없음', station_id });
      }
      centerLat = base.lat;
      centerLon = base.lon;
    } else {
      centerLat = Number(lat);
      centerLon = Number(lng);
    }

    if (!isFiniteNumber(centerLat) || !isFiniteNumber(centerLon)) {
      return res.status(400).json({ error: 'lat/lng 형식 오류' });
    }

    // 예측 시점 (+minutes)
    const forecastTime = new Date(Date.now() + minutes * 60 * 1000);
    const hour = forecastTime.getHours();
    const day_of_week = forecastTime.getDay();
    const is_weekend = day_of_week === 0 || day_of_week === 6 ? 1 : 0;
    const holiday_kr = isHoliday(forecastTime) ? 1 : 0;
    const is_peak_hour =
      (hour >= 7 && hour <= 9) || (hour >= 17 && hour <= 19) ? 1 : 0;
    const time_category = hour < 12 ? 0 : hour < 18 ? 1 : 2;

    // 날씨 (중심 기준)
    const weather = await getForecastWeather(centerLat, centerLon);
    const comfort_score = calculateDiscomfort(weather.temp, weather.humidity);
    const is_rain = weather.rainfall > 0 ? 1 : 0;

    // 반경 내 타깃(좌표 유효성)
    const targets = allStations.filter((info) => {
      if (!isFiniteNumber(info?.lat) || !isFiniteNumber(info?.lon)) return false;
      const d = haversine(centerLat, centerLon, info.lat, info.lon);
      return d <= radius;
    });

    console.log(
      `📍 center=(${centerLat}, ${centerLon}) radius=${radius}m targets=${targets.length} forecast(+${minutes}m @ ${hour}h)`
    );

    // 예측 호출 함수
    const callPredict = async (info) => {
      const station_id_encoded = parseInt(normalizeId(info.station_id), 10) || 0;

      const features = {
        hour,
        day_of_week,
        is_weekend,
        holiday_kr,
        temperature: weather.temp,
        rainfall: weather.rainfall,
        wind_speed: weather.wind_speed,
        humidity: weather.humidity,
        comfort_score,
        is_peak_hour,
        is_rain,
        start_lat: info.lat,
        start_lon: info.lon,
        time_of_day_category_encoded: time_category,
        station_id_encoded,
      };

      const flaskRes = await axios.post(PREDICT_URL, features, { timeout: 8000 });

      // 🔒 예측값 음수 방지
      const rawPred = Number(flaskRes.data.predicted_demand);
      const predicted = Math.max(0, Math.round(rawPred));

      const supply = Number(info.bike_count ?? 0);
      const net_stock = supply - predicted;

      return {
        id: info.station_id,     // ST-프리픽스 포함
        name: info.station_name,
        predicted_demand: predicted,
        supply,
        net_stock,
        lat: info.lat,
        lon: info.lon,
      };
    };

    // 동시성 제한 + 재시도
    const settled = await mapWithLimit(
      targets,
      CONCURRENCY,
      (info) => withRetry(() => callPredict(info))
    );

    const result = [];
    const overflow = [];
    const underflow = [];
    const errors = [];

    for (const p of settled) {
      if (p.status === 'fulfilled') {
        const row = p.value;
        result.push(row);
        if (row.net_stock <= -UNDER_GAP) {
          underflow.push({
            id: row.id,
            net_stock: row.net_stock,
            lat: row.lat,
            lon: row.lon,
          });
        } else if (row.net_stock >= OVER_GAP) {
          overflow.push({
            id: row.id,
            net_stock: row.net_stock,
            lat: row.lat,
            lon: row.lon,
          });
        }
      } else {
        errors.push(String(p.reason?.message || p.reason));
      }
    }

    // 가까운 매칭으로 재배치 플랜 생성
    const rebalancing_plan = [];
    const usedOver = new Set();
    const usedUnder = new Set();

    for (const over of overflow) {
      let best = null;
      let bestDist = Infinity;
      for (const under of underflow) {
        if (usedUnder.has(under.id)) continue;
        const dist = haversine(over.lat, over.lon, under.lat, under.lon);
        if (dist < bestDist) {
          bestDist = dist;
          best = under;
        }
      }
      if (best) {
        const move_count = Math.min(
          over.net_stock - OVER_GAP,               // 과잉에서 임계 이상만 이동
          Math.abs(best.net_stock + UNDER_GAP)     // 부족 채우기
        );
        if (move_count > 0) {
          rebalancing_plan.push({
            from: over.id,
            to: best.id,
            move_count,
            distance: Math.round(bestDist),
          });
          usedOver.add(over.id);
          usedUnder.add(best.id);
        }
      }
    }

    // ⚙️ 시연용 보완(부족이 없는데 선이 하나도 없을 때)
    if (rebalancing_plan.length === 0 && underflow.length === 0 && overflow.length > 0) {
      const candidates = [...result]
        .filter((r) => r.net_stock <= 1)             // 살짝 낮은 곳
        .sort((a, b) => a.net_stock - b.net_stock)
        .slice(0, 3);

      for (const over of overflow) {
        let best = null;
        let bestDist = Infinity;
        for (const c of candidates) {
          if (c.id === over.id) continue;
          const dist = haversine(over.lat, over.lon, c.lat, c.lon);
          if (dist < bestDist) { bestDist = dist; best = c; }
        }
        if (best) {
          const move = Math.max(1, Math.min(over.net_stock - OVER_GAP, 3)); // 최소 1, 과도제한
          rebalancing_plan.push({
            from: over.id,
            to: best.id,
            move_count: move,
            distance: Math.round(bestDist),
            demo: true,  // 프론트에서 표시용
          });
          break; // 한 줄이라도 보이게 1건만 생성
        }
      }
    }

    console.log(
      `✅ reBalancePlan done: result=${result.length} (plan=${rebalancing_plan.length}, fail=${errors.length}) in ${Date.now() - startedAt}ms`
    );
    if (errors.length) console.warn('⚠️ some predictions failed:', errors.slice(0, 3));

    return res.status(200).json({
      center: { lat: centerLat, lon: centerLon },
      minutes,
      radius,
      prediction_time: {
        forecast_time: forecastTime.toISOString(),
        forecast_hour: hour,
      },
      result,            // [{ id, name, predicted_demand, supply, net_stock, lat, lon }]
      overflow,          // [{ id, net_stock, lat, lon }]
      underflow,         // [{ id, net_stock, lat, lon }]
      rebalancing_plan,  // [{ from, to, move_count, distance, demo? }]
      failed: errors.length,
      thresholds: { UNDER_GAP, OVER_GAP },
    });
  } catch (err) {
    console.error('🔴 reBalancePlan error:', err?.message);
    return res
      .status(500)
      .json({ error: '재배치 계획 오류 발생', detail: err?.message });
  }
}

// ✅ 두 경로 모두 지원 (프론트가 어떤 걸 호출해도 동작)
router.post('/rebalance-plan', handleRebalance);
router.post('/range-predict', handleRebalance);

module.exports = router;




/*
// routes/reBalancePlanRoute.js
// 재배치 계획 (반경 기반 + Flask 예측 호출)

const express = require('express');
const axios = require('axios');
const router = express.Router();
const { isHoliday } = require('holiday-kr');
const { getForecastWeather } = require('../services/weatherService');
const fetchBikeStations = require('../services/fetchBikeStatus');

// ========================= 환경설정 =========================
const FLASK_BASE = process.env.FLASK_BASE || 'http://127.0.0.1:5050';
const PREDICT_URL = `${FLASK_BASE}/predict`;
console.log('[reBalancePlan] PREDICT_URL =', PREDICT_URL);

// 부족/과잉 판단 임계값 (기본: 부족 1대 이하, 과잉 2대 이상)
const UNDER_GAP = Number(process.env.UNDER_GAP ?? 1);
const OVER_GAP  = Number(process.env.OVER_GAP  ?? 2);

// 동시성/재시도
const CONCURRENCY = Number(process.env.PREDICT_CONCURRENCY ?? 6);
const RETRIES     = Number(process.env.PREDICT_RETRIES ?? 2);
const RETRY_DELAY = Number(process.env.PREDICT_RETRY_DELAY_MS ?? 120);

// ========================= 유틸 =========================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isFiniteNumber = (v) => Number.isFinite(v) && !Number.isNaN(v);
const normalizeId = (id) => String(id ?? '').trim().replace(/^ST-/, '');

const calculateDiscomfort = (temp, humidity) =>
  0.81 * temp + 0.01 * humidity * (0.99 * temp - 14.3) + 46.3;

const haversine = (lat1, lon1, lat2, lon2) => {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
};

const findStationById = (all, inputId) => {
  const n = normalizeId(inputId);
  return (
    all.find((s) => normalizeId(s.station_id) === n) ||
    all.find((s) => s.station_id === `ST-${n}`) ||
    null
  );
};

// 동시성 제한 map (외부 라이브러리 없이)
async function mapWithLimit(items, limit, iteratee) {
  const ret = [];
  const executing = new Set();
  for (const item of items) {
    const p = (async () => await iteratee(item))();
    ret.push(p);
    executing.add(p);
    p.finally(() => executing.delete(p));
    if (executing.size >= limit) {
      await Promise.race(executing);
    }
  }
  return Promise.allSettled(ret);
}

// 재시도 래퍼
async function withRetry(fn, { retries = RETRIES, delayMs = RETRY_DELAY } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < retries) await sleep(delayMs);
    }
  }
  throw lastErr;
}

// ========================= 라우트 =========================
// POST /api/ai/rebalance (mounted path 기준)
// body: { station_id?: "ST-1234", lat?: number, lng?: number, minutes?: number, radius?: number }
router.post('/', async (req, res) => {
  const startedAt = Date.now();
  const body = req.body || {};
  const { station_id, lat, lng } = body;
  const minutes = Number(body.minutes ?? 60);
  const radius = Number(body.radius ?? 1000);

  console.log('🔹 reBalancePlan req:', body);

  try {
    // 입력 검증
    if (!station_id && !(isFiniteNumber(lat) && isFiniteNumber(lng))) {
      return res.status(400).json({ error: 'station_id 또는 lat/lng가 필요합니다.' });
    }

    // 실시간 정류소 전체
    const allStations = await fetchBikeStations();

    // 중심 좌표 결정
    let centerLat, centerLon;
    if (station_id) {
      const base = findStationById(allStations, station_id);
      if (!base) {
        return res.status(404).json({ error: '정류소 정보 없음', station_id });
      }
      centerLat = base.lat;
      centerLon = base.lon;
    } else {
      centerLat = Number(lat);
      centerLon = Number(lng);
    }

    if (!isFiniteNumber(centerLat) || !isFiniteNumber(centerLon)) {
      return res.status(400).json({ error: 'lat/lng 형식 오류' });
    }

    // 예측 시점 (+minutes)
    const forecastTime = new Date(Date.now() + minutes * 60 * 1000);
    const hour = forecastTime.getHours();
    const day_of_week = forecastTime.getDay();
    const is_weekend = day_of_week === 0 || day_of_week === 6 ? 1 : 0;
    const holiday_kr = isHoliday(forecastTime) ? 1 : 0;
    const is_peak_hour =
      (hour >= 7 && hour <= 9) || (hour >= 17 && hour <= 19) ? 1 : 0;
    const time_category = hour < 12 ? 0 : hour < 18 ? 1 : 2;

    // 날씨 (중심 기준)
    const weather = await getForecastWeather(centerLat, centerLon);
    const comfort_score = calculateDiscomfort(weather.temp, weather.humidity);
    const is_rain = weather.rainfall > 0 ? 1 : 0;

    // 반경 내 타깃(좌표 유효성)
    const targets = allStations.filter((info) => {
      if (!isFiniteNumber(info?.lat) || !isFiniteNumber(info?.lon)) return false;
      const d = haversine(centerLat, centerLon, info.lat, info.lon);
      return d <= radius;
    });

    console.log(
      `📍 center=(${centerLat}, ${centerLon}) radius=${radius}m targets=${targets.length} forecast(+${minutes}m @ ${hour}h)`
    );

    // 예측 호출 함수
    const callPredict = async (info) => {
      const station_id_encoded = parseInt(normalizeId(info.station_id), 10) || 0;

      const features = {
        hour,
        day_of_week,
        is_weekend,
        holiday_kr,
        temperature: weather.temp,
        rainfall: weather.rainfall,
        wind_speed: weather.wind_speed,
        humidity: weather.humidity,
        comfort_score,
        is_peak_hour,
        is_rain,
        start_lat: info.lat,
        start_lon: info.lon,
        time_of_day_category_encoded: time_category,
        station_id_encoded,
      };

      const flaskRes = await axios.post(PREDICT_URL, features, { timeout: 8000 });

      // 🔒 예측값 음수 방지
      const rawPred = Number(flaskRes.data.predicted_demand);
      const predicted = Math.max(0, Math.round(rawPred));

      const supply = Number(info.bike_count ?? 0);
      const net_stock = supply - predicted;

      return {
        id: info.station_id,     // ST-프리픽스 포함
        name: info.station_name,
        predicted_demand: predicted,
        supply,
        net_stock,
        lat: info.lat,
        lon: info.lon,
      };
    };

    // 동시성 제한 + 재시도
    const settled = await mapWithLimit(
      targets,
      CONCURRENCY,
      (info) => withRetry(() => callPredict(info))
    );

    const result = [];
    const overflow = [];
    const underflow = [];
    const errors = [];

    for (const p of settled) {
      if (p.status === 'fulfilled') {
        const row = p.value;
        result.push(row);
        if (row.net_stock <= -UNDER_GAP) {
          underflow.push({
            id: row.id,
            net_stock: row.net_stock,
            lat: row.lat,
            lon: row.lon,
          });
        } else if (row.net_stock >= OVER_GAP) {
          overflow.push({
            id: row.id,
            net_stock: row.net_stock,
            lat: row.lat,
            lon: row.lon,
          });
        }
      } else {
        errors.push(String(p.reason?.message || p.reason));
      }
    }

    // 가까운 매칭으로 재배치 플랜 생성
    const rebalancing_plan = [];
    const usedOver = new Set();
    const usedUnder = new Set();

    for (const over of overflow) {
      let best = null;
      let bestDist = Infinity;
      for (const under of underflow) {
        if (usedUnder.has(under.id)) continue;
        const dist = haversine(over.lat, over.lon, under.lat, under.lon);
        if (dist < bestDist) {
          bestDist = dist;
          best = under;
        }
      }
      if (best) {
        const move_count = Math.min(
          over.net_stock - OVER_GAP,               // 과잉에서 임계 이상만 이동
          Math.abs(best.net_stock + UNDER_GAP)     // 부족 채우기
        );
        if (move_count > 0) {
          rebalancing_plan.push({
            from: over.id,
            to: best.id,
            move_count,
            distance: Math.round(bestDist),
          });
          usedOver.add(over.id);
          usedUnder.add(best.id);
        }
      }
    }

    // ⚙️ 시연용 보완(부족이 없는데 선이 하나도 없을 때)
    if (rebalancing_plan.length === 0 && underflow.length === 0 && overflow.length > 0) {
      const candidates = [...result]
        .filter((r) => r.net_stock <= 1)             // 살짝 낮은 곳
        .sort((a, b) => a.net_stock - b.net_stock)
        .slice(0, 3);

      for (const over of overflow) {
        let best = null;
        let bestDist = Infinity;
        for (const c of candidates) {
          if (c.id === over.id) continue;
          const dist = haversine(over.lat, over.lon, c.lat, c.lon);
          if (dist < bestDist) { bestDist = dist; best = c; }
        }
        if (best) {
          const move = Math.max(1, Math.min(over.net_stock - OVER_GAP, 3)); // 최소 1, 과도제한
          rebalancing_plan.push({
            from: over.id,
            to: best.id,
            move_count: move,
            distance: Math.round(bestDist),
            demo: true,  // 프론트에서 표시용(옵션)
          });
          break; // 한 줄이라도 보이게 1건만 생성
        }
      }
    }

    console.log(
      `✅ reBalancePlan done: result=${result.length} (plan=${rebalancing_plan.length}, fail=${errors.length}) in ${Date.now() - startedAt}ms`
    );
    if (errors.length) console.warn('⚠️ some predictions failed:', errors.slice(0, 3));

    return res.status(200).json({
      center: { lat: centerLat, lon: centerLon },
      minutes,
      radius,
      prediction_time: {
        forecast_time: forecastTime.toISOString(),
        forecast_hour: hour,
      },
      result,            // [{ id, name, predicted_demand, supply, net_stock, lat, lon }]
      overflow,          // [{ id, net_stock, lat, lon }]
      underflow,         // [{ id, net_stock, lat, lon }]
      rebalancing_plan,  // [{ from, to, move_count, distance, demo? }]
      failed: errors.length,
      thresholds: { UNDER_GAP, OVER_GAP },
    });
  } catch (err) {
    console.error('🔴 reBalancePlan error:', err?.message);
    return res
      .status(500)
      .json({ error: '재배치 계획 오류 발생', detail: err?.message });
  }
});

module.exports = router;
*/

/*
// routes/reBalancePlanRoute.js
// 반경 예측 + 재배치 계획 (range-predict)

const express = require('express');
const axios = require('axios');
const router = express.Router();
const { isHoliday } = require('holiday-kr');
const { getForecastWeather } = require('../services/weatherService');
const fetchBikeStations = require('../services/fetchBikeStatus');

// ✅ Flask 호출 기본 주소 (.env 우선)
const FLASK_BASE = process.env.FLASK_BASE || 'http://127.0.0.1:5050';
const PREDICT_URL = `${FLASK_BASE}/predict`;
console.log('[range-predict] PREDICT_URL =', PREDICT_URL);

// 🌡 불쾌지수
const calculateDiscomfort = (temp, humidity) =>
  0.81 * temp + 0.01 * humidity * (0.99 * temp - 14.3) + 46.3;

// 📍 하버사인(미터)
const haversine = (lat1, lon1, lat2, lon2) => {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
};

// 🔧 유틸
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isFiniteNumber = (v) => Number.isFinite(v) && !Number.isNaN(v);
const normalizeId = (id) => String(id ?? '').trim().replace(/^ST-/, '');
const findStationById = (all, inputId) => {
  const n = normalizeId(inputId);
  return all.find((s) => normalizeId(s.station_id) === n) || null;
};

// 🔧 동시성 제한(map)
async function mapWithLimit(items, limit, iteratee) {
  const ret = [];
  const executing = new Set();
  for (const item of items) {
    const p = (async () => await iteratee(item))();
    ret.push(p);
    executing.add(p);
    p.finally(() => executing.delete(p));
    if (executing.size >= limit) await Promise.race(executing);
  }
  return Promise.allSettled(ret);
}

// 🔁 재시도 래퍼
async function withRetry(fn, { retries = 2, delayMs = 150 } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < retries) await sleep(delayMs);
    }
  }
  throw lastErr;
}

/**
 * POST /
 * body: {
 *   station_id?: string,   // 기준 정류소 (없으면 lat/lng 기준)
 *   lat?: number, lng?: number,
 *   minutes?: number,      // 기본 60
 *   radius?: number        // 기본 1000
 * }
 */
router.post('/', async (req, res) => {
  const startedAt = Date.now();
  const body = req.body || {};
  const { station_id, lat, lng } = body;
  const minutes = Number(body.minutes ?? 60);
  const radius = Number(body.radius ?? 1000);

  console.log('🔹 range-predict req:', body);

  try {
    if (!station_id && !(isFiniteNumber(lat) && isFiniteNumber(lng))) {
      return res.status(400).json({ error: 'station_id 또는 lat/lng가 필요합니다.' });
    }

    // 실시간 정류소 전체
    const allStations = await fetchBikeStations();

    // 중심 좌표
    let centerLat, centerLon, baseStation = null;
    if (station_id) {
      baseStation = findStationById(allStations, station_id);
      if (!baseStation) {
        return res.status(404).json({
          error: '정류소 정보 없음',
          station_id,
          sample: allStations.slice(0, 10).map(s => s.station_id),
        });
      }
      centerLat = baseStation.lat;
      centerLon = baseStation.lon;
    } else {
      centerLat = Number(lat);
      centerLon = Number(lng);
    }

    if (!isFiniteNumber(centerLat) || !isFiniteNumber(centerLon)) {
      return res.status(400).json({ error: 'lat/lng 형식 오류' });
    }

    // ⏱️ 예측 시점: +minutes 후
    const forecastTime = new Date(Date.now() + minutes * 60 * 1000);
    const hour = forecastTime.getHours();
    const day_of_week = forecastTime.getDay();
    const is_weekend = day_of_week === 0 || day_of_week === 6 ? 1 : 0;
    const holiday_kr = isHoliday(forecastTime) ? 1 : 0;
    const is_peak_hour =
      (hour >= 7 && hour <= 9) || (hour >= 17 && hour <= 19) ? 1 : 0;
    const time_category = hour < 12 ? 0 : hour < 18 ? 1 : 2;

    // 🌦 날씨 (중심 좌표 기준)
    const weather = await getForecastWeather(centerLat, centerLon);
    const comfort_score = calculateDiscomfort(weather.temp, weather.humidity);
    const is_rain = weather.rainfall > 0 ? 1 : 0;

    // 반경 내 타깃
    const targets = allStations.filter((info) => {
      if (!isFiniteNumber(info?.lat) || !isFiniteNumber(info?.lon)) return false;
      const d = haversine(centerLat, centerLon, info.lat, info.lon);
      return d <= radius;
    });

    console.log(
      `📍 center=(${centerLat}, ${centerLon}) radius=${radius}m targets=${targets.length} forecast(+${minutes}m @ ${hour}h)`
    );

    // 개별 예측 호출
    const callPredict = async (info) => {
      const station_id_encoded = parseInt(normalizeId(info.station_id), 10) || 0;

      const features = {
        hour,
        day_of_week,
        is_weekend,
        holiday_kr,
        temperature: weather.temp,
        rainfall: weather.rainfall,
        wind_speed: weather.wind_speed,
        humidity: weather.humidity,
        comfort_score,
        is_peak_hour,
        is_rain,
        start_lat: info.lat,
        start_lon: info.lon,
        time_of_day_category_encoded: time_category,
        station_id_encoded,
      };

      const flaskRes = await axios.post(PREDICT_URL, features, { timeout: 8000 });
      const predicted = Math.round(flaskRes.data.predicted_demand);
      const supply = Number(info.bike_count ?? 0);
      const net_stock = supply - predicted;

      return {
        id: info.station_id,
        name: info.station_name,
        predicted_demand: predicted,
        supply,
        net_stock,
        lat: info.lat,
        lon: info.lon,
      };
    };

    // 🔒 동시성 제한 + 재시도
    const CONCURRENCY = 6;
    const settled = await mapWithLimit(
      targets,
      CONCURRENCY,
      (info) => withRetry(() => callPredict(info), { retries: 2, delayMs: 120 })
    );

    const result = [];
    const overflow = [];   // net_stock > 2
    const underflow = [];  // net_stock < -2
    const errors = [];

    for (const p of settled) {
      if (p.status === 'fulfilled') {
        const row = p.value;
        result.push(row);
        if (row.net_stock < -2)
          underflow.push(row);
        else if (row.net_stock > 2)
          overflow.push(row);
      } else {
        errors.push(String(p.reason?.message || p.reason));
      }
    }

    // 🔄 재배치 매칭 (가까운 언더플로우와 매칭)
    const rebalancing_plan = [];
    const usedOver = new Set();
    const usedUnder = new Set();

    for (const over of overflow) {
      let best = null;
      let bestDist = Infinity;
      for (const under of underflow) {
        if (usedUnder.has(under.id)) continue;
        const dist = haversine(over.lat, over.lon, under.lat, under.lon);
        if (dist < bestDist) {
          bestDist = dist;
          best = under;
        }
      }
      if (best) {
        const move_count = Math.min(
          over.net_stock - 2,
          Math.abs(best.net_stock + 2)
        );
        if (move_count > 0) {
          rebalancing_plan.push({
            from: { id: over.id, name: over.name, lat: over.lat, lon: over.lon },
            to:   { id: best.id, name: best.name, lat: best.lat, lon: best.lon },
            move_count,
            distance: Math.round(bestDist),
          });
          usedOver.add(over.id);
          usedUnder.add(best.id);
        }
      }
    }

    console.log(
      `✅ range-predict done: result=${result.length} plan=${rebalancing_plan.length} (fail=${errors.length}) in ${Date.now() - startedAt}ms`
    );
    if (errors.length) console.warn('⚠️ some predictions failed:', errors.slice(0, 3));

    return res.status(200).json({
      center: { lat: centerLat, lon: centerLon },
      base_station: baseStation
        ? {
            station_id: baseStation.station_id,
            station_name: baseStation.station_name,
            lat: baseStation.lat,
            lon: baseStation.lon,
          }
        : null,
      minutes,
      radius,
      prediction_time: {
        forecast_time: forecastTime.toISOString(),
        forecast_hour: hour,
      },
      result,            // [{ id, name, predicted_demand, supply, net_stock, lat, lon }]
      overflow,          // surplus
      underflow,         // shortage
      rebalancing_plan,  // [{ from:{id,name,lat,lon}, to:{...}, move_count, distance }]
      failed: errors.length,
    });
  } catch (err) {
    console.error('🔴 range-predict error:', err?.message);
    return res.status(500).json({ error: '재배치 계획 오류 발생', detail: err?.message });
  }
});

module.exports = router;

/* //반경예측 잘됨됨
// routes/reBalancePlanRoute.js
// 반경 예측 (range-predict)

const express = require('express');
const axios = require('axios');
const router = express.Router();
const { isHoliday } = require('holiday-kr');
const { getForecastWeather } = require('../services/weatherService');
const fetchBikeStations = require('../services/fetchBikeStatus');

// ✅ Flask 호출 기본 주소 (.env 우선)
const FLASK_BASE = process.env.FLASK_BASE || 'http://127.0.0.1:5050';
const PREDICT_URL = `${FLASK_BASE}/predict`;
console.log('[range-predict] PREDICT_URL =', PREDICT_URL);

// 🌡 불쾌지수
const calculateDiscomfort = (temp, humidity) =>
  0.81 * temp + 0.01 * humidity * (0.99 * temp - 14.3) + 46.3;

// 📍 하버사인(미터)
const haversine = (lat1, lon1, lat2, lon2) => {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
};

// 🔧 유틸
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isFiniteNumber = (v) => Number.isFinite(v) && !Number.isNaN(v);
const normalizeId = (id) => String(id ?? '').trim().replace(/^ST-/, '');
const findStationById = (all, inputId) => {
  const n = normalizeId(inputId);
  return all.find((s) => normalizeId(s.station_id) === n) || null;
};

// 🔧 동시성 제한(map) - 외부 라이브러리 없이
async function mapWithLimit(items, limit, iteratee) {
  const ret = [];
  const executing = new Set();
  for (const item of items) {
    const p = (async () => await iteratee(item))();
    ret.push(p);
    executing.add(p);
    p.finally(() => executing.delete(p));
    if (executing.size >= limit) {
      await Promise.race(executing);
    }
  }
  return Promise.allSettled(ret);
}

// 🔁 재시도 래퍼
async function withRetry(fn, { retries = 2, delayMs = 150 } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < retries) await sleep(delayMs);
    }
  }
  throw lastErr;
}

// 📌 POST /range-predict
// body: { station_id?: "ST-1234", lat?: number, lng?: number, minutes?: number, radius?: number }
router.post('/', async (req, res) => {
  const startedAt = Date.now();
  const body = req.body || {};
  const { station_id, lat, lng } = body;
  const minutes = Number(body.minutes ?? 60);
  const radius = Number(body.radius ?? 1000);

  console.log('🔹 range-predict req:', body);

  try {
    if (!station_id && !(isFiniteNumber(lat) && isFiniteNumber(lng))) {
      return res
        .status(400)
        .json({ error: 'station_id 또는 lat/lng가 필요합니다.' });
    }

    // 실시간 정류소 전체
    const allStations = await fetchBikeStations();

    // 중심 좌표
    let centerLat, centerLon;
    if (station_id) {
      const base = findStationById(allStations, station_id);
      if (!base)
        return res.status(404).json({ error: '정류소 정보 없음', station_id });
      centerLat = base.lat;
      centerLon = base.lon;
    } else {
      centerLat = Number(lat);
      centerLon = Number(lng);
    }

    // 입력 좌표 sanity check
    if (!isFiniteNumber(centerLat) || !isFiniteNumber(centerLon)) {
      return res.status(400).json({ error: 'lat/lng 형식 오류' });
    }

    // ⏱️ 예측 시점: +minutes 후
    const forecastTime = new Date(Date.now() + minutes * 60 * 1000);
    const hour = forecastTime.getHours();
    const day_of_week = forecastTime.getDay();
    const is_weekend = day_of_week === 0 || day_of_week === 6 ? 1 : 0;
    const holiday_kr = isHoliday(forecastTime) ? 1 : 0;
    const is_peak_hour =
      (hour >= 7 && hour <= 9) || (hour >= 17 && hour <= 19) ? 1 : 0;
    const time_category = hour < 12 ? 0 : hour < 18 ? 1 : 2;

    // 🌦 날씨 (중심 좌표 기준)
    const weather = await getForecastWeather(centerLat, centerLon);
    const comfort_score = calculateDiscomfort(weather.temp, weather.humidity);
    const is_rain = weather.rainfall > 0 ? 1 : 0;

    // 반경 내 타깃 (좌표 유효성 필터)
    const targets = allStations.filter((info) => {
      if (!isFiniteNumber(info?.lat) || !isFiniteNumber(info?.lon)) return false;
      const d = haversine(centerLat, centerLon, info.lat, info.lon);
      return d <= radius;
    });

    console.log(
      `📍 center=(${centerLat}, ${centerLon}) radius=${radius}m targets=${targets.length} forecast(+${minutes}m @ ${hour}h)`
    );

    // 개별 예측 호출
    const callPredict = async (info) => {
      const station_id_encoded = parseInt(normalizeId(info.station_id), 10) || 0;

      const features = {
        hour,
        day_of_week,
        is_weekend,
        holiday_kr,
        temperature: weather.temp,
        rainfall: weather.rainfall,
        wind_speed: weather.wind_speed,
        humidity: weather.humidity,
        comfort_score,
        is_peak_hour,
        is_rain,
        start_lat: info.lat,
        start_lon: info.lon,
        time_of_day_category_encoded: time_category,
        station_id_encoded,
      };

      const flaskRes = await axios.post(PREDICT_URL, features, {
        timeout: 8000,
      });
      const predicted = Math.round(flaskRes.data.predicted_demand);
      const supply = Number(info.bike_count ?? 0);
      const net_stock = supply - predicted;

      return {
        id: info.station_id,                 // 프론트는 ST- 프리픽스 제거해서 사용
        name: info.station_name,             // ✅ 이름도 함께
        predicted_demand: predicted,
        supply,
        net_stock,
        lat: info.lat,
        lon: info.lon,
      };
    };

    // 🔒 동시성 제한 + 재시도
    const CONCURRENCY = 6;
    const settled = await mapWithLimit(
      targets,
      CONCURRENCY,
      (info) => withRetry(() => callPredict(info), { retries: 2, delayMs: 120 })
    );

    const result = [];
    const overflow = [];
    const underflow = [];
    const errors = [];

    for (const p of settled) {
      if (p.status === 'fulfilled') {
        const row = p.value;
        result.push(row);
        if (row.net_stock < -2)
          underflow.push({
            id: row.id,
            net_stock: row.net_stock,
            lat: row.lat,
            lon: row.lon,
          });
        else if (row.net_stock > 2)
          overflow.push({
            id: row.id,
            net_stock: row.net_stock,
            lat: row.lat,
            lon: row.lon,
          });
      } else {
        errors.push(String(p.reason?.message || p.reason));
      }
    }

    // 간단 매칭
    const rebalancing_plan = [];
    const usedOver = new Set();
    const usedUnder = new Set();

    for (const over of overflow) {
      let best = null;
      let bestDist = Infinity;
      for (const under of underflow) {
        if (usedUnder.has(under.id)) continue;
        const dist = haversine(over.lat, over.lon, under.lat, under.lon);
        if (dist < bestDist) {
          bestDist = dist;
          best = under;
        }
      }
      if (best) {
        const move_count = Math.min(
          over.net_stock - 2,
          Math.abs(best.net_stock + 2)
        );
        if (move_count > 0) {
          rebalancing_plan.push({
            from: over.id,
            to: best.id,
            move_count,
            distance: Math.round(bestDist),
          });
          usedOver.add(over.id);
          usedUnder.add(best.id);
        }
      }
    }

    console.log(
      `✅ range-predict done: result=${result.length} (fail=${errors.length}) in ${
        Date.now() - startedAt
      }ms`
    );
    if (errors.length) console.warn('⚠️ some predictions failed:', errors.slice(0, 3));

    return res.status(200).json({
      center: { lat: centerLat, lon: centerLon },
      minutes,
      radius,
      prediction_time: {
        forecast_time: forecastTime.toISOString(),
        forecast_hour: hour,
      },
      result, // [{ id, name, predicted_demand, supply, net_stock, lat, lon }]
      overflow,
      underflow,
      rebalancing_plan,
      failed: errors.length, // 디버그용
    });
  } catch (err) {
    console.error('🔴 range-predict error:', err?.message);
    return res
      .status(500)
      .json({ error: '재배치 계획 오류 발생', detail: err?.message });
  }
});

module.exports = router;
*/

/* //전역추측 잘 작동되는 코드
// routes/reBalancePlanRoute.js
const express = require('express');
const axios = require('axios');
const router = express.Router();
const { isHoliday } = require('holiday-kr');
const { getForecastWeather } = require('../services/weatherService');
const fetchBikeStations = require('../services/fetchBikeStatus');

const FLASK_BASE = process.env.FLASK_BASE || 'http://127.0.0.1:5050';
const PREDICT_URL = `${FLASK_BASE}/predict`;

// 🌡 불쾌지수
const calculateDiscomfort = (temp, humidity) =>
  0.81 * temp + 0.01 * humidity * (0.99 * temp - 14.3) + 46.3;

// 📍 하버사인(미터)
const haversine = (lat1, lon1, lat2, lon2) => {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
};

// 🔧 유틸
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isFiniteNumber = (v) => Number.isFinite(v) && !Number.isNaN(v);

// 🔧 동시성 제한 map (라이브러리 없이)
async function mapWithLimit(items, limit, iteratee) {
  const ret = [];
  const executing = new Set();
  for (const item of items) {
    const p = (async () => await iteratee(item))();
    ret.push(p);
    executing.add(p);
    p.finally(() => executing.delete(p));
    if (executing.size >= limit) {
      await Promise.race(executing);
    }
  }
  return Promise.allSettled(ret);
}

// 🔁 재시도 래퍼
async function withRetry(fn, { retries = 2, delayMs = 150 } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < retries) await sleep(delayMs);
    }
  }
  throw lastErr;
}

// 📌 POST /range-predict
// body: { station_id?: "ST-1234", lat?: number, lng?: number, minutes?: number, radius?: number }
router.post('/', async (req, res) => {
  const startedAt = Date.now();
  const body = req.body || {};
  const { station_id, lat, lng } = body;
  const minutes = Number(body.minutes ?? 60);
  const radius = Number(body.radius ?? 1000);

  console.log('🔹 range-predict req:', body);

  try {
    if (!station_id && !(isFiniteNumber(lat) && isFiniteNumber(lng))) {
      return res
        .status(400)
        .json({ error: 'station_id 또는 lat/lng가 필요합니다.' });
    }

    // 실시간 정류소 전체
    const allStations = await fetchBikeStations();

    // 중심 좌표
    let centerLat, centerLon;
    if (station_id) {
      const base = allStations.find((s) => s.station_id === station_id);
      if (!base)
        return res.status(404).json({ error: '정류소 정보 없음', station_id });
      centerLat = base.lat;
      centerLon = base.lon;
    } else {
      centerLat = Number(lat);
      centerLon = Number(lng);
    }

    // 입력 좌표 sanity check
    if (!isFiniteNumber(centerLat) || !isFiniteNumber(centerLon)) {
      return res.status(400).json({ error: 'lat/lng 형식 오류' });
    }

    // 현재 피처
    const now = new Date();
    const hour = now.getHours();
    const day_of_week = now.getDay();
    const is_weekend = day_of_week === 0 || day_of_week === 6 ? 1 : 0;
    const holiday_kr = isHoliday(now) ? 1 : 0;
    const is_peak_hour =
      (hour >= 7 && hour <= 9) || (hour >= 17 && hour <= 19) ? 1 : 0;
    const time_category = hour < 12 ? 0 : hour < 18 ? 1 : 2;

    // 날씨
    const weather = await getForecastWeather(centerLat, centerLon);
    const comfort_score = calculateDiscomfort(weather.temp, weather.humidity);
    const is_rain = weather.rainfall > 0 ? 1 : 0;

    // 반경 내 타깃 (좌표 유효성 필터 추가)
    const targets = allStations.filter((info) => {
      if (
        !isFiniteNumber(info?.lat) ||
        !isFiniteNumber(info?.lon)
      )
        return false;
      const d = haversine(centerLat, centerLon, info.lat, info.lon);
      return d <= radius;
    });

    console.log(
      `📍 center=(${centerLat}, ${centerLon}) radius=${radius}m targets=${targets.length}`
    );

    // 예측 호출 함수
    const callPredict = async (info) => {
      const station_id_encoded = parseInt(
        String(info.station_id).replace('ST-', ''),
        10
      );

      const features = {
        hour,
        day_of_week,
        is_weekend,
        holiday_kr,
        temperature: weather.temp,
        rainfall: weather.rainfall,
        wind_speed: weather.wind_speed,
        humidity: weather.humidity,
        comfort_score,
        is_peak_hour,
        is_rain,
        start_lat: info.lat,
        start_lon: info.lon,
        time_of_day_category_encoded: time_category,
        station_id_encoded,
      };

      const flaskRes = await axios.post(PREDICT_URL, features, {
        timeout: 8000,
      });
      const predicted = Math.round(flaskRes.data.predicted_demand);
      const supply = Number(info.bike_count ?? 0);
      const net_stock = supply - predicted;

      return {
        id: info.station_id, // 프론트에서 ST-프리픽스 제거해 사용
        predicted_demand: predicted,
        supply,
        net_stock,
        lat: info.lat,
        lon: info.lon,
      };
    };

    // 🔒 동시성 제한 + 재시도
    const CONCURRENCY = 6;
    const settled = await mapWithLimit(
      targets,
      CONCURRENCY,
      (info) => withRetry(() => callPredict(info), { retries: 2, delayMs: 120 })
    );

    const result = [];
    const overflow = [];
    const underflow = [];
    const errors = [];

    for (const p of settled) {
      if (p.status === 'fulfilled') {
        const row = p.value;
        result.push(row);
        if (row.net_stock < -2)
          underflow.push({
            id: row.id,
            net_stock: row.net_stock,
            lat: row.lat,
            lon: row.lon,
          });
        else if (row.net_stock > 2)
          overflow.push({
            id: row.id,
            net_stock: row.net_stock,
            lat: row.lat,
            lon: row.lon,
          });
      } else {
        errors.push(String(p.reason?.message || p.reason));
      }
    }

    // 간단 매칭
    const rebalancing_plan = [];
    const usedOver = new Set();
    const usedUnder = new Set();

    for (const over of overflow) {
      let best = null;
      let bestDist = Infinity;
      for (const under of underflow) {
        if (usedUnder.has(under.id)) continue;
        const dist = haversine(over.lat, over.lon, under.lat, under.lon);
        if (dist < bestDist) {
          bestDist = dist;
          best = under;
        }
      }
      if (best) {
        const move_count = Math.min(
          over.net_stock - 2,
          Math.abs(best.net_stock + 2)
        );
        if (move_count > 0) {
          rebalancing_plan.push({
            from: over.id,
            to: best.id,
            move_count,
            distance: Math.round(bestDist),
          });
          usedOver.add(over.id);
          usedUnder.add(best.id);
        }
      }
    }

    console.log(
      `✅ range-predict done: result=${result.length} (ok=${result.length}, fail=${errors.length}) in ${
        Date.now() - startedAt
      }ms`
    );
    if (errors.length) console.warn('⚠️ some predictions failed:', errors.slice(0,3));

    return res.status(200).json({
      center: { lat: centerLat, lon: centerLon },
      minutes,
      radius,
      result, // [{ id, predicted_demand, supply, net_stock, lat, lon }]
      overflow,
      underflow,
      rebalancing_plan,
      failed: errors.length, // 디버그용
    });
  } catch (err) {
    console.error('🔴 range-predict error:', err?.message);
    return res
      .status(500)
      .json({ error: '재배치 계획 오류 발생', detail: err?.message });
  }
});

module.exports = router;
*/



/* //부분적으로 전역추측이 안돼는 코드
// routes/reBalancePlanRoute.js
// 📦 필요한 모듈 불러오기
const express = require('express');
const axios = require('axios');
const router = express.Router();
const { isHoliday } = require('holiday-kr');
const { getForecastWeather } = require('../services/weatherService');
const fetchBikeStations = require('../services/fetchBikeStatus');

// 🌡️ 불쾌지수 계산 함수
const calculateDiscomfort = (temp, humidity) => {
  return 0.81 * temp + 0.01 * humidity * (0.99 * temp - 14.3) + 46.3;
};

// 📍 하버사인 거리 계산 함수 (미터 단위)
const haversine = (lat1, lon1, lat2, lon2) => {
  const toRad = deg => deg * Math.PI / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
            Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
};

// 📌 POST /range-predict
// 입력 형태 1) { station_id: "ST-1234", minutes?, radius? }  ← 기존 그대로 동작
// 입력 형태 2) { lat: 37.xx, lng: 126.xx, minutes?, radius? } ← 새로 추가
router.post('/', async (req, res) => {
  console.log('🔹 재배치(반경) 예측 요청 수신:', req.body);

  try {
    const { station_id, lat, lng } = req.body || {};
    const minutes = Number(req.body?.minutes ?? 60);
    const radius = Number(req.body?.radius ?? 1000);

    if (!station_id && !(lat && lng)) {
      return res.status(400).json({ error: 'station_id 또는 lat/lng가 필요합니다.' });
    }

    // 🔄 실시간 따릉이 데이터 전체 가져오기
    const allStations = await fetchBikeStations();

    // 📌 중심 좌표 결정 (station_id 우선, 없으면 lat/lng 사용)
    let centerLat, centerLon;
    if (station_id) {
      const baseStation = allStations.find(st => st.station_id === station_id);
      if (!baseStation) return res.status(404).json({ error: '정류소 정보 없음' });
      centerLat = baseStation.lat;
      centerLon = baseStation.lon;
    } else {
      centerLat = parseFloat(lat);
      centerLon = parseFloat(lng);
    }

    // 📆 현재 시간 기반 피처 생성
    const now = new Date();
    const hour = now.getHours();
    const day_of_week = now.getDay();
    const is_weekend = (day_of_week === 0 || day_of_week === 6) ? 1 : 0;
    const holiday_kr = isHoliday(now) ? 1 : 0;
    const is_peak_hour = (hour >= 7 && hour <= 9) || (hour >= 17 && hour <= 19) ? 1 : 0;
    const time_category = hour < 12 ? 0 : hour < 18 ? 1 : 2;

    // 🌦️ 날씨 정보 (중심 좌표 기준)
    const weather = await getForecastWeather(centerLat, centerLon);
    const comfort_score = calculateDiscomfort(weather.temp, weather.humidity);
    const is_rain = weather.rainfall > 0 ? 1 : 0;

    // 🔍 예측 결과 및 재배치 대상 초기화
    const result = [];
    const overflow = [];
    const underflow = [];

    // 📡 반경 내 정류소 예측 반복
    const targets = allStations.filter((info) => {
      const d = haversine(centerLat, centerLon, info.lat, info.lon);
      return d <= radius;
    });

    // 병렬 예측 요청 (속도 개선)
    const predictions = await Promise.allSettled(
      targets.map(async (info) => {
        const features = {
          hour,
          day_of_week,
          is_weekend,
          holiday_kr,
          temperature: weather.temp,
          rainfall: weather.rainfall,
          wind_speed: weather.wind_speed,
          humidity: weather.humidity,
          comfort_score,
          is_peak_hour,
          is_rain,
          start_lat: info.lat,
          start_lon: info.lon,
          time_of_day_category_encoded: time_category,
          station_id_encoded: parseInt(String(info.station_id).replace('ST-', '')), // 단순 인코딩
          // minutes는 현재 모델에서 직접 쓰지 않지만 필요시 전달 가능
        };
        const flaskRes = await axios.post('http://localhost:5050/predict', features);
        const predicted = Math.round(flaskRes.data.predicted_demand);

        const supply = info.bike_count ?? 0;
        const net_stock = supply - predicted;

        // 재배치 분류
        if (net_stock < -2) underflow.push({ id: info.station_id, net_stock, lat: info.lat, lon: info.lon });
        else if (net_stock > 2) overflow.push({ id: info.station_id, net_stock, lat: info.lat, lon: info.lon });

        return { id: info.station_id, predicted_demand: predicted, supply, net_stock };
      })
    );

    predictions.forEach((p) => { if (p.status === 'fulfilled') result.push(p.value); });

    // 🔄 간단 매칭 로직
    const rebalancing_plan = [];
    const usedOverflow = new Set();
    const usedUnderflow = new Set();

    for (const over of overflow) {
      let bestMatch = null;
      let minDistance = Infinity;

      for (const under of underflow) {
        if (usedUnderflow.has(under.id)) continue;
        const dist = haversine(over.lat, over.lon, under.lat, under.lon);
        if (dist < minDistance) {
          minDistance = dist;
          bestMatch = under;
        }
      }

      if (bestMatch) {
        const move_count = Math.min(over.net_stock - 2, Math.abs(bestMatch.net_stock + 2));
        if (move_count > 0) {
          rebalancing_plan.push({
            from: over.id,
            to: bestMatch.id,
            move_count,
            distance: Math.round(minDistance),
          });
          usedOverflow.add(over.id);
          usedUnderflow.add(bestMatch.id);
        }
      }
    }

    // 📤 응답
    res.status(200).json({
      center: { lat: centerLat, lon: centerLon },
      minutes,
      radius,
      result,               // [{ id, predicted_demand, supply, net_stock }, ...]
      overflow,
      underflow,
      rebalancing_plan,
    });

  } catch (error) {
    console.error('🔴 재배치(반경) 예측 오류:', error?.message);
    res.status(500).json({ error: '재배치 계획 오류 발생', detail: error?.message });
  }
});

module.exports = router;
*/

/*
// 📦 필요한 모듈 불러오기
const express = require('express');
const axios = require('axios');
const router = express.Router();
const { isHoliday } = require('holiday-kr');
const { getForecastWeather } = require('../services/weatherService');
const fetchBikeStations = require('../services/fetchBikeStatus');

// 🌡️ 불쾌지수 계산 함수
const calculateDiscomfort = (temp, humidity) => {
  return 0.81 * temp + 0.01 * humidity * (0.99 * temp - 14.3) + 46.3;
};

// 📍 하버사인 거리 계산 함수 (미터 단위)
const haversine = (lat1, lon1, lat2, lon2) => {
  const toRad = deg => deg * Math.PI / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
            Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
};

// 📌 POST /predict-rebalance
router.post('/', async (req, res) => {
  console.log('🔹 재배치 계획 요청 수신');

  try {
    const { station_id } = req.body;
    if (!station_id) return res.status(400).json({ error: 'station_id가 필요합니다.' });

    // 🔄 실시간 따릉이 데이터 전체 가져오기
    const allStations = await fetchBikeStations();

    // 📌 기준 정류소 설정 (base station)
    const baseStation = allStations.find(st => st.station_id === station_id);
    if (!baseStation) return res.status(404).json({ error: '정류소 정보 없음' });

    const { lat: baseLat, lon: baseLon } = baseStation;

    // 📆 현재 시간 기반 피처 생성
    const now = new Date();
    const hour = now.getHours();
    const day_of_week = now.getDay();
    const is_weekend = (day_of_week === 0 || day_of_week === 6) ? 1 : 0;
    const holiday_kr = isHoliday(now) ? 1 : 0;
    const is_peak_hour = (hour >= 7 && hour <= 9) || (hour >= 17 && hour <= 19) ? 1 : 0;
    const time_category = hour < 12 ? 0 : hour < 18 ? 1 : 2;

    // 🌦️ 날씨 정보 호출
    const weather = await getForecastWeather(baseLat, baseLon);
    console.log('📦 날씨 데이터:', weather);

    // 불쾌지수 및 강수 여부 피처 생성
    const comfort_score = calculateDiscomfort(weather.temp, weather.humidity);
    const is_rain = weather.rainfall > 0 ? 1 : 0;

    // 🔍 예측 결과 및 재배치 대상 초기화
    const result = [];
    const overflow = [];
    const underflow = [];

    // 📡 기준 반경 1km 내 정류소 예측 반복
    for (const info of allStations) {
      const distance = haversine(baseLat, baseLon, info.lat, info.lon);
      if (distance > 1000) continue;

      // 🔧 예측에 사용할 피처 구성
      const features = {
        hour,
        day_of_week,
        is_weekend,
        holiday_kr,
        temperature: weather.temp,
        rainfall: weather.rainfall,
        wind_speed: weather.wind_speed,
        humidity: weather.humidity,
        comfort_score,
        is_peak_hour,
        is_rain,
        start_lat: info.lat,
        start_lon: info.lon,
        time_of_day_category_encoded: time_category,
        station_id_encoded: parseInt(info.station_id.replace('ST-', '')) // 단순 인코딩
      };

      // 🔮 Flask 서버에 예측 요청
      const flaskRes = await axios.post('http://localhost:5050/predict', features);
      const predicted = Math.round(flaskRes.data.predicted_demand);

      // 📊 현재 공급량 및 수요 차이 계산
      const supply = info.bike_count ?? 0;
      const net_stock = supply - predicted;

      // 📌 재배치 대상 분류
      if (net_stock < -2) underflow.push({ id: info.station_id, net_stock, lat: info.lat, lon: info.lon });
      else if (net_stock > 2) overflow.push({ id: info.station_id, net_stock, lat: info.lat, lon: info.lon });

      // 결과 저장
      result.push({ id: info.station_id, predicted_demand: predicted, supply, net_stock });
    }

    // 🔄 재배치 매칭 로직 (가장 가까운 언더플로우에 매칭)
    const rebalancing_plan = [];
    const usedOverflow = new Set();
    const usedUnderflow = new Set();

    for (const over of overflow) {
      let bestMatch = null;
      let minDistance = Infinity;

      for (const under of underflow) {
        if (usedUnderflow.has(under.id)) continue;
        const dist = haversine(over.lat, over.lon, under.lat, under.lon);
        if (dist < minDistance) {
          minDistance = dist;
          bestMatch = under;
        }
      }

      if (bestMatch) {
        const move_count = Math.min(over.net_stock - 2, Math.abs(bestMatch.net_stock + 2));
        if (move_count > 0) {
          rebalancing_plan.push({
            from: over.id,
            to: bestMatch.id,
            move_count,
            distance: Math.round(minDistance)
          });
          usedOverflow.add(over.id);
          usedUnderflow.add(bestMatch.id);
        }
      }
    }

    // 📤 응답 전송
    res.status(200).json({ result, overflow, underflow, rebalancing_plan });

  } catch (error) {
    console.error('🔴 재배치 계획 오류:', error.message);
    res.status(500).json({ error: '재배치 계획 오류 발생', detail: error.message });
  }
});

module.exports = router;
*/
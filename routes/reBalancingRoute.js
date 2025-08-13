// routes/reBalancingRoute.js
// 단일 정류소 예측 (predict)

const express = require('express');
const axios = require('axios');
const router = express.Router();
const { isHoliday } = require('holiday-kr');
const { getForecastWeather } = require('../services/weatherService');
const fetchBikeStations = require('../services/fetchBikeStatus');

// ✅ Flask 호출 기본 주소 (.env 우선)
const FLASK_BASE = process.env.FLASK_BASE || 'http://127.0.0.1:5050';
const PREDICT_URL = `${FLASK_BASE}/predict`;
console.log('[single-predict] PREDICT_URL =', PREDICT_URL);

// 🌡 불쾌지수
const calculateDiscomfort = (temp, humidity) =>
  0.81 * temp + 0.01 * humidity * (0.99 * temp - 14.3) + 46.3;

// ID 정규화/검색
const normalizeId = (id) => String(id ?? '').trim().replace(/^ST-/, '');
const findStation = (all, inputId) => {
  const n = normalizeId(inputId);
  return all.find((s) => normalizeId(s.station_id) === n) || null;
};

// 📌 POST /predict
// body: { station_id: "ST-1234" | "1234", supply: number, minutes?: number }
router.post('/', async (req, res) => {
  console.log('🔹 단일 정류소 예측 요청:', req.body);
  try {
    const { station_id, supply, minutes = 60 } = req.body || {};
    if (!station_id || supply == null) {
      return res.status(400).json({ error: 'station_id와 supply는 필수입니다.' });
    }

    // 실시간 데이터에서 대상 정류소 찾기
    const all = await fetchBikeStations();
    const target = findStation(all, station_id);
    if (!target) {
      console.log(`❌ 정류소 '${station_id}' 찾을 수 없음`);
      return res.status(404).json({
        error: '정류소 정보 없음',
        requested_id: station_id,
        available_sample: all.slice(0, 5).map((s) => s.station_id),
      });
    }

    // ⏱️ 예측 시점: +minutes 후
    const forecastTime = new Date(Date.now() + Number(minutes) * 60 * 1000);
    const hour = forecastTime.getHours();
    const day_of_week = forecastTime.getDay();
    const is_weekend = day_of_week === 0 || day_of_week === 6 ? 1 : 0;
    const holiday_kr = isHoliday(forecastTime) ? 1 : 0;
    const is_peak_hour =
      (hour >= 7 && hour <= 9) || (hour >= 17 && hour <= 19) ? 1 : 0;
    const time_category = hour < 12 ? 0 : hour < 18 ? 1 : 2;

    // 🌦 날씨 (정류소 좌표)
    const weather = await getForecastWeather(target.lat, target.lon);
    const comfort_score = calculateDiscomfort(weather.temp, weather.humidity);
    const is_rain = weather.rainfall > 0 ? 1 : 0;

    const station_id_encoded = parseInt(normalizeId(target.station_id), 10) || 0;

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
      start_lat: target.lat,
      start_lon: target.lon,
      time_of_day_category_encoded: time_category,
      station_id_encoded,
    };

    // 🔮 Flask 예측 요청
    const flaskRes = await axios.post(PREDICT_URL, features, { timeout: 8000 });
    const predicted = Math.round(flaskRes.data.predicted_demand);
    const net_stock = Number(supply) - predicted;

    let action = 'pass';
    let move_count = 0;
    if (net_stock < -2) {
      action = 'add';
      move_count = Math.abs(net_stock + 2);
    } else if (net_stock > 2) {
      action = 'remove';
      move_count = net_stock - 2;
    }

    return res.json({
      station_id: target.station_id,
      station_name: target.station_name,
      lat: target.lat,
      lon: target.lon,
      supply: Number(supply),
      current_bikes: target.bike_count,
      predicted_demand: predicted,
      net_stock,
      action,
      move_count,
      prediction_time: {
        forecast_in_minutes: Number(minutes),
        forecast_time: forecastTime.toISOString(),
        forecast_hour: hour,
      },
      weather_info: {
        temperature: weather.temp,
        humidity: weather.humidity,
        rainfall: weather.rainfall,
        wind_speed: weather.wind_speed,
        comfort_score: Math.round(comfort_score),
        is_rain: is_rain === 1,
      },
    });
  } catch (error) {
    console.error('🔴 재배치 예측 오류:', error.message);
    if (error.response?.status === 404) {
      return res.status(404).json({ error: 'Flask 서버에 연결할 수 없습니다.' });
    }
    return res
      .status(500)
      .json({ error: '재배치 예측 오류가 발생했습니다.', detail: error.message });
  }
});

module.exports = router;


/*
const express = require('express');
const axios = require('axios');
const router = express.Router();
const stationEncodeMap = require('../data/stationEncodeMap.js');
const { isHoliday } = require('holiday-kr');
const { getForecastWeather } = require('../services/weatherService');

// ✅ Flask 호출 기본 주소를 .env에서 받음
const FLASK_BASE = process.env.FLASK_BASE || 'http://127.0.0.1:5050';
const PREDICT_URL = `${FLASK_BASE}/predict`;
console.log('[reBalancingRoute] PREDICT_URL =', PREDICT_URL);

// 불편도 계산
const calculateDiscomfort = (temp, humidity) => {
  return 0.81 * temp + 0.01 * humidity * (0.99 * temp - 14.3) + 46.3;
};

// 재배치 예측
router.post('/', async (req, res) => {
  try {
    const { station_id, supply } = req.body;
    if (!station_id || supply == null) {
      return res.status(400).json({ error: 'station_id와 supply는 필수입니다.' });
    }

    // 🔹 자동 피처 생성
    const now = new Date();
    const hour = now.getHours();
    const day_of_week = now.getDay();
    const is_weekend = (day_of_week === 0 || day_of_week === 6) ? 1 : 0;
    const holiday_kr = isHoliday(now) ? 1 : 0;

    const weather = await getForecastWeather(37.5665, 126.9780);
    const comfort_score = calculateDiscomfort(weather.temp, weather.humidity);
    const is_peak_hour = (hour >= 7 && hour <= 9) || (hour >= 17 && hour <= 19) ? 1 : 0;
    const time_category = hour < 12 ? 0 : hour < 18 ? 1 : 2;
    const is_rain = weather.rainfall > 0 ? 1 : 0;

    const encoded = stationEncodeMap[station_id];
    if (!encoded) return res.status(400).json({ error: '알 수 없는 station_id 입니다.' });

    const station_id_encoded = encoded.encoded_id;
    const start_lat = encoded.lat;
    const start_lon = encoded.lon;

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
      start_lat,
      start_lon,
      time_of_day_category_encoded: time_category,
      station_id_encoded
    };

    // 🔹 Flask 예측 요청
    const flaskRes = await axios.post(PREDICT_URL, features, { timeout: 8000 });
    const predicted = Math.round(flaskRes.data.predicted_demand);
    const net_stock = supply - predicted;

    let action = 'pass';
    if (net_stock < -2) action = 'add';
    else if (net_stock > 2) action = 'remove';

    res.json({
      station_id,
      supply,
      predicted_demand: predicted,
      net_stock,
      action
    });

  } catch (error) {
    console.error('재배치 예측 오류:', error.response?.data || error.message);
    res.status(500).json({ error: '재배치 예측 오류가 발생했습니다.' });
  }
});

module.exports = router;
*/
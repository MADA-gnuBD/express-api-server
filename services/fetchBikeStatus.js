
require('dotenv').config(); // .env 파일에서 환경변수 불러오기
const axios = require('axios');

const API_KEY = process.env.DAREUNGI_API_KEY;

// 🗂️ 캐시 설정
let stationCache = null;
let lastCacheTime = null;
const CACHE_DURATION = 2 * 60 * 1000; // 2분 캐시

// 🔄 전체 정류소 강제 수집 함수 (페이지네이션 사용)
async function fetchAllStationsFromAPI() {
  const allStations = [];
  let currentPage = 1;
  const pageSize = 1000;
  let totalCollected = 0;

  console.log('🚀 전체 정류소 강제 수집 시작 (뒷번호 정류소 포함 보장)');

  try {
    // 최대 10페이지까지 시도 (10000개 정류소)
    while (currentPage <= 10) {
      const startIndex = (currentPage - 1) * pageSize + 1;
      const endIndex = currentPage * pageSize;
      const url = `http://openapi.seoul.go.kr:8088/${API_KEY}/json/bikeList/${startIndex}/${endIndex}`;

      console.log(`📡 페이지 ${currentPage} 요청: ${startIndex}-${endIndex}`);

      try {
        const res = await axios.get(url);
        const apiData = res.data?.rentBikeStatus;
        
        if (!apiData) {
          console.log(`❌ 페이지 ${currentPage}: API 응답에 rentBikeStatus가 없음`);
          break;
        }

        const rows = apiData.row || [];
        const totalCount = apiData.list_total_count || 0;
        
        console.log(`📊 페이지 ${currentPage}: ${rows.length}개 정류소 수신 (API 전체: ${totalCount}개)`);

        if (rows.length === 0) {
          console.log(`✅ 페이지 ${currentPage}: 더 이상 데이터 없음 - 수집 완료`);
          break;
        }

        // 첫 번째 페이지에서 샘플 데이터 로깅
        if (currentPage === 1) {
          console.log('📋 첫 페이지 원본 API 데이터 샘플:', {
            stationId: rows[0].stationId,
            stationName: rows[0].stationName,
            totalCount: totalCount
          });
        }

        // 각 정류소 정보 추출 및 정리
        const stations = rows.map(st => ({
          station_id: st.stationId,
          station_name: st.stationName,
          lat: parseFloat(st.stationLatitude),
          lon: parseFloat(st.stationLongitude),
          bike_count: parseInt(st.parkingBikeTotCnt),
          rack_count: parseInt(st.rackTotCnt),
        }));

        allStations.push(...stations);
        totalCollected += stations.length;

        console.log(`✅ 페이지 ${currentPage} 완료: +${stations.length}개 (누적: ${totalCollected}개)`);

        // 마지막 페이지에서 ID 범위 로깅
        if (stations.length > 0) {
          const pageIds = stations.map(st => st.station_id).sort();
          console.log(`🔍 페이지 ${currentPage} ID 범위: ${pageIds[0]} ~ ${pageIds[pageIds.length - 1]}`);
        }

        // 더 받을 데이터가 없으면 종료
        if (rows.length < pageSize) {
          console.log(`✅ 페이지 ${currentPage}: 마지막 페이지 완료`);
          break;
        }

        currentPage++;
        
        // API 호출 간격 (서버 부하 방지)
        await new Promise(resolve => setTimeout(resolve, 150));

      } catch (pageError) {
        console.error(`❌ 페이지 ${currentPage} 호출 실패:`, pageError.response?.status, pageError.message);
        
        // 404나 400이면 더 이상 페이지가 없음
        if (pageError.response?.status === 404 || pageError.response?.status === 400) {
          console.log(`✅ 페이지 ${currentPage}: 더 이상 페이지 없음 - 수집 완료`);
          break;
        }
        
        // 다른 에러는 다음 페이지 시도
        currentPage++;
      }
    }

  } catch (err) {
    console.error('❌ 전체 수집 과정에서 오류:', err.message);
  }

  console.log(`🎯 전체 수집 완료: ${allStations.length}개 정류소`);
  
  if (allStations.length > 0) {
    // 전체 정류소 ID 범위 확인
    const allIds = allStations.map(st => st.station_id).sort();
    console.log(`🔍 전체 정류소 ID 범위: ${allIds[0]} ~ ${allIds[allIds.length - 1]}`);
    
    // ST-2031 특별 확인
    const hasST2031 = allStations.find(st => st.station_id === 'ST-2031');
    if (hasST2031) {
      console.log(`🎉 ST-2031 정류소 발견!:`, {
        id: hasST2031.station_id,
        name: hasST2031.station_name,
        lat: hasST2031.lat,
        lon: hasST2031.lon
      });
    } else {
      console.log(`⚠️ ST-2031 정류소 없음`);
      console.log(`📝 높은 번호 정류소 샘플:`, allIds.slice(-10)); // 마지막 10개
    }
  }

  return allStations;
}

// 📦 메인 함수 - 캐시 확인 후 API 호출
async function fetchBikeStations() {
  const now = Date.now();
  
  // 🗂️ 캐시 확인
  if (stationCache && lastCacheTime && (now - lastCacheTime) < CACHE_DURATION) {
    console.log(`⚡ 캐시된 데이터 사용 (${Math.round((now - lastCacheTime) / 1000)}초 전, ${stationCache.length}개 정류소)`);
    return stationCache;
  }
  
  console.log('🔄 새로운 전체 정류소 데이터 요청...');
  
  try {
    const stations = await fetchAllStationsFromAPI();
    
    // 🗂️ 캐시 업데이트
    if (stations.length > 0) {
      stationCache = stations;
      lastCacheTime = now;
      console.log(`💾 캐시 업데이트 완료 (${stations.length}개 정류소, 2분간 유지)`);
    }
    
    return stations;
  } catch (error) {
    console.error('❌ 새 데이터 요청 실패, 캐시된 데이터 반환:', error.message);
    return stationCache || [];
  }
}

module.exports = fetchBikeStations;



/* //원본코드드
require('dotenv').config(); // .env 파일에서 환경변수 불러오기
const axios = require('axios');

const API_KEY = process.env.DAREUNGI_API_KEY;

async function fetchBikeStations() {
  const url = `http://openapi.seoul.go.kr:8088/${API_KEY}/json/bikeList/1/1000`;

  try {
    const res = await axios.get(url);
    const rows = res.data?.rentBikeStatus?.row || [];

    // 각 정류소 정보 추출 및 정리
    const stations = rows.map(st => ({
      station_id: st.stationId,
      station_name: st.stationName,
      lat: parseFloat(st.stationLatitude),
      lon: parseFloat(st.stationLongitude),
      bike_count: parseInt(st.parkingBikeTotCnt),
      rack_count: parseInt(st.rackTotCnt),
    }));

    return stations;
  } catch (err) {
    console.error('❌ 따릉이 API 호출 실패:', err.message);
    return [];
  }
}

module.exports = fetchBikeStations;
*/
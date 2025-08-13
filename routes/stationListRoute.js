const express = require('express');
const router = express.Router();
const fetchBikeStations = require('../services/fetchBikeStatus');

// 전체 정류소 목록 조회
router.get('/', async (req, res) => {
  console.log('🔹 전체 정류소 목록 조회 요청 수신');
  
  try {
    const { page = 1, limit = 50, search } = req.query;
    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    
    console.log(`📋 요청 정보: page=${pageNum}, limit=${limitNum}, search=${search || '없음'}`);
    
    // 실시간 정류소 데이터 가져오기
    const allStations = await fetchBikeStations();
    
    let filteredStations = allStations;
    
    // 검색어가 있으면 필터링
    if (search) {
      const searchLower = search.toLowerCase();
      filteredStations = allStations.filter(station => 
        station.station_id.toLowerCase().includes(searchLower) ||
        station.station_name.toLowerCase().includes(searchLower)
      );
      console.log(`🔍 검색 결과: ${filteredStations.length}개 정류소`);
    }
    
    // 페이지네이션 적용
    const startIndex = (pageNum - 1) * limitNum;
    const endIndex = startIndex + limitNum;
    const paginatedStations = filteredStations.slice(startIndex, endIndex);
    
    const totalCount = filteredStations.length;
    const totalPages = Math.ceil(totalCount / limitNum);
    
    res.json({
      success: true,
      data: {
        stations: paginatedStations,
        pagination: {
          current_page: pageNum,
          total_pages: totalPages,
          total_count: totalCount,
          limit: limitNum,
          has_next: pageNum < totalPages,
          has_prev: pageNum > 1
        }
      }
    });
    
  } catch (error) {
    console.error('❌ 정류소 목록 조회 실패:', error.message);
    res.status(500).json({ 
      success: false, 
      error: '정류소 목록 조회 중 오류가 발생했습니다.' 
    });
  }
});

// 특정 정류소 상세 정보 조회
router.get('/:stationId', async (req, res) => {
  console.log('🔹 특정 정류소 상세 정보 조회 요청 수신');
  
  try {
    const { stationId } = req.params;
    
    console.log(`🔍 요청된 정류소 ID: ${stationId}`);
    
    // 실시간 정류소 데이터 가져오기
    const allStations = await fetchBikeStations();
    
    // 정류소 찾기 (다양한 형태 지원)
    let targetStation = allStations.find(st => st.station_id === stationId);
    
    // ST- 접두사 제거하여 재시도
    if (!targetStation && stationId.startsWith('ST-')) {
      const numericId = stationId.replace('ST-', '');
      targetStation = allStations.find(st => st.station_id === numericId || st.station_id === `ST-${numericId}`);
    }
    
    // 숫자 ID에 ST- 접두사 추가하여 재시도
    if (!targetStation && /^\d+$/.test(stationId)) {
      targetStation = allStations.find(st => st.station_id === `ST-${stationId}` || st.station_id === stationId);
    }
    
    if (!targetStation) {
      console.log(`❌ 정류소 '${stationId}' 찾을 수 없음`);
      return res.status(404).json({ 
        success: false,
        error: '정류소를 찾을 수 없습니다.',
        requested_id: stationId
      });
    }
    
    console.log(`✅ 정류소 찾음: ${targetStation.station_id} - ${targetStation.station_name}`);
    
    res.json({
      success: true,
      data: targetStation
    });
    
  } catch (error) {
    console.error('❌ 정류소 상세 정보 조회 실패:', error.message);
    res.status(500).json({ 
      success: false, 
      error: '정류소 상세 정보 조회 중 오류가 발생했습니다.' 
    });
  }
});

// 정류소 통계 정보 조회
router.get('/stats/summary', async (req, res) => {
  console.log('🔹 정류소 통계 정보 조회 요청 수신');
  
  try {
    // 실시간 정류소 데이터 가져오기
    const allStations = await fetchBikeStations();
    
    if (allStations.length === 0) {
      return res.status(404).json({
        success: false,
        error: '정류소 데이터가 없습니다.'
      });
    }
    
    // 통계 계산
    const totalStations = allStations.length;
    const totalBikes = allStations.reduce((sum, station) => sum + station.bike_count, 0);
    const totalRacks = allStations.reduce((sum, station) => sum + station.rack_count, 0);
    const avgBikesPerStation = Math.round(totalBikes / totalStations);
    const avgRacksPerStation = Math.round(totalRacks / totalStations);
    
    // 자전거가 많은 정류소 TOP 10
    const topBikeStations = allStations
      .sort((a, b) => b.bike_count - a.bike_count)
      .slice(0, 10)
      .map(station => ({
        station_id: station.station_id,
        station_name: station.station_name,
        bike_count: station.bike_count,
        rack_count: station.rack_count
      }));
    
    // 자전거가 없는 정류소 개수
    const emptyStations = allStations.filter(station => station.bike_count === 0).length;
    
    // ID 범위
    const stationIds = allStations.map(st => st.station_id).sort();
    const idRange = {
      min: stationIds[0],
      max: stationIds[stationIds.length - 1]
    };
    
    res.json({
      success: true,
      data: {
        summary: {
          total_stations: totalStations,
          total_bikes: totalBikes,
          total_racks: totalRacks,
          avg_bikes_per_station: avgBikesPerStation,
          avg_racks_per_station: avgRacksPerStation,
          empty_stations: emptyStations,
          utilization_rate: Math.round((totalBikes / totalRacks) * 100)
        },
        top_bike_stations: topBikeStations,
        id_range: idRange
      }
    });
    
  } catch (error) {
    console.error('❌ 정류소 통계 정보 조회 실패:', error.message);
    res.status(500).json({ 
      success: false, 
      error: '정류소 통계 정보 조회 중 오류가 발생했습니다.' 
    });
  }
});

module.exports = router;

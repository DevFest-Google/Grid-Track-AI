// GridWise Earth Engine Code Editor export. Run, then open the CSV link in Console.
var basins = ee.FeatureCollection('WWF/HydroSHEDS/v1/Basins/hybas_12');
var proxy = function(site, ids) {
  var region = basins.filter(ee.Filter.inList('HYBAS_ID', ids)).geometry(30);
  return ee.Feature(region, {site: site, areaKm2: region.area(30).divide(1e6)});
};
var zones = ee.FeatureCollection([
  proxy('upperKotmale', [4121601870, 4121601940, 4121601980]),
  proxy('victoria', [4121158110, 4121158120, 4121158130, 4121158140,
    4121158280, 4121158470, 4121158480, 4121601670, 4121601720,
    4121601740, 4121601770, 4121601870, 4121601940, 4121601980])
]);
var rainfall = ee.ImageCollection('UCSB-CHG/CHIRPS/DAILY')
  .filterDate('2024-05-01', '2025-04-01').select('precipitation');
var weighted = rainfall.map(function(image) {
  var area = ee.Image.pixelArea().updateMask(image.mask());
  return image.multiply(area).rename('weighted').addBands(area.rename('area'))
    .set('system:index', image.date().format('yyyyMMdd'));
});
var stats = weighted.toBands().reduceRegions({
  collection: zones,
  reducer: ee.Reducer.sum(),
  crs: ee.Image(rainfall.first()).projection()
});
var dates = ee.List.sequence(0, 334).map(function(offset) {
  return ee.Date('2024-05-01').advance(offset, 'day');
});
var rows = ee.FeatureCollection(stats.toList(2).map(function(entry) {
  var region = ee.Feature(entry);
  return ee.FeatureCollection(dates.map(function(date) {
    date = ee.Date(date);
    var key = date.format('yyyyMMdd');
    return ee.Feature(null, {
      date: date.format('yyyy-MM-dd'),
      site: region.get('site'),
      areaKm2: region.get('areaKm2'),
      rainMm: ee.Number(region.get(key.cat('_weighted'))).divide(region.get(key.cat('_area')))
    });
  }));
})).flatten();
print('Download GridWise rainfall CSV', rows.getDownloadURL('csv', ['date', 'site', 'areaKm2', 'rainMm'], 'gridwise-ee-rainfall'));

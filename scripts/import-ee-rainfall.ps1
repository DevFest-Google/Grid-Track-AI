param([Parameter(Mandatory)][string]$InputPath,
  [string]$OutputPath = (Join-Path $PSScriptRoot '../data/research/catchment-rainfall.json'))
$ErrorActionPreference = 'Stop'
$locale = [Globalization.CultureInfo]::InvariantCulture
$reference = Get-Content -Raw (Join-Path $PSScriptRoot '../data/research/chirps-climateserv.json') | ConvertFrom-Json -AsHashtable
$catchments = $reference.catchments
$days = [ordered]@{}
$areas = @{}
foreach ($row in Import-Csv -LiteralPath $InputPath) {
  if (!$catchments.Contains($row.site) -or !$reference.days.Contains($row.date)) {
    throw "Unexpected site or date: $($row.site) $($row.date)"
  }
  if (!$days.Contains($row.date)) { $days[$row.date] = @{} }
  if ($days[$row.date].ContainsKey($row.site)) { throw "Duplicate record: $($row.site) $($row.date)" }
  $value = [double]::Parse($row.rainMm, $locale)
  $area = [double]::Parse($row.areaKm2, $locale)
  if (![double]::IsFinite($value) -or $value -lt 0 -or ![double]::IsFinite($area) -or $area -le 0) {
    throw "Invalid rainfall or area: $($row.site) $($row.date)"
  }
  if ($areas.ContainsKey($row.site) -and [math]::Abs($areas[$row.site] - $area) -gt 0.00001) {
    throw "Inconsistent basin area for $($row.site)"
  }
  $areas[$row.site] = $area
  $days[$row.date][$row.site] = $value
}
if ($days.Count -ne $reference.days.Count -or @($days.Values | Where-Object Count -ne $catchments.Count).Count) {
  throw 'The Earth Engine CSV must include both catchments on every source date.'
}
foreach ($site in $catchments.Keys) { $catchments[$site].areaKm2 = $areas[$site] }
$orderedDays = [ordered]@{}
foreach ($key in ($days.Keys | Sort-Object)) { $orderedDays[$key] = $days[$key] }
[ordered]@{
  source = 'Google Earth Engine Code Editor'
  rainfallAsset = 'UCSB-CHG/CHIRPS/DAILY'
  basinAsset = 'WWF/HydroSHEDS/v1/Basins/hybas_12'
  catchments = $catchments
  days = $orderedDays
} | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $OutputPath -Encoding utf8

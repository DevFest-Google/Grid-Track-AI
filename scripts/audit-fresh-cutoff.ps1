param(
  [Parameter(Mandatory)][string]$InputPath,
  [string]$OutputPath = (Join-Path $PSScriptRoot '../data/research/fresh-cutoff-audit.json')
)
$ErrorActionPreference = 'Stop'
$culture = [Globalization.CultureInfo]::InvariantCulture
$startDate = [datetime]'2026-11-25'
$endDate = [datetime]'2026-12-08'
$columns = 'major_hydro_mw','minihydro_mw','coal_mw','thermal_oil_mw','wind_mw','solar_mw','biomass_mw'
$grouped = Import-Csv -LiteralPath $InputPath | Group-Object report_date -AsHashTable -AsString
$results = for ($date = $startDate; $date -le $endDate; $date = $date.AddDays(1)) {
  $key = $date.ToString('yyyy-MM-dd', $culture)
  if (!$grouped.ContainsKey($key)) { throw "Missing actual dispatch for $key" }
  $shares = @{}
  foreach ($row in $grouped[$key]) {
    $stamp = [datetime]::ParseExact($row.timestamp,'yyyy-MM-dd HH:mm:ss',$culture)
    if ($stamp.Date -ne $date -or $stamp.ToString('HH:mm',$culture) -ne $row.time -or
        $stamp.Minute % 15 -ne 0 -or $stamp.Second -ne 0) { throw "Invalid clock value for $key" }
    $minutes = [int]$stamp.TimeOfDay.TotalMinutes
    if ($minutes -le 420 -or $minutes -gt 1260) { continue }
    if ($shares.ContainsKey($minutes)) { throw "Duplicate slot for $key at $minutes" }
    $values = @{}
    foreach ($field in $columns) {
      $value = [double]::Parse($row.$field, $culture)
      if (![double]::IsFinite($value) -or ($field -ne 'wind_mw' -and $value -lt -1e-9)) {
        throw "Invalid $field for $key"
      }
      $values[$field] = if ($field -eq 'wind_mw') { $value } else { [math]::Max(0, $value) }
    }
    $generation = ($values.Values | Measure-Object -Sum).Sum
    if ($generation -le 0 -or $values.coal_mw + $values.thermal_oil_mw -gt $generation) {
      throw "Invalid generation balance for $key at $minutes"
    }
    $shares[$minutes] = ($values.coal_mw + $values.thermal_oil_mw) / $generation
  }
  if ($shares.Count -ne 56) { throw "Expected 56 eligible quarter-hour observations for $key" }
  $starts = foreach ($hour in 7..17) {
    $score = 0.0
    for ($offset = 15; $offset -le 240; $offset += 15) {
      $slot = $hour * 60 + $offset
      if (!$shares.ContainsKey($slot)) { throw "Missing slot for $key at $slot" }
      $score += $shares[$slot] * 6.25
    }
    [pscustomobject]@{ start = $hour; cost = $score }
  }
  $best = $starts | Sort-Object cost,start | Select-Object -First 1
  $usual = $starts | Where-Object start -eq 17
  [ordered]@{ date = $key; cutoffSlst = $date.AddDays(-1).ToString('yyyy-MM-dd') + 'T18:00:00+05:30'
    bestObservedStartHour = $best.start; usualCostKwh = $usual.cost; bestCostKwh = $best.cost
    missedOpportunityKwh = $usual.cost - $best.cost }
}
$missed = @($results | Where-Object missedOpportunityKwh -GT 0.0000001).Count
$material = @($results | Where-Object missedOpportunityKwh -GE 4).Count
$gap = ($results.missedOpportunityKwh | Measure-Object -Average -Sum)
[ordered]@{
  source = 'National System Operator (Private) Limited via developing-country.org'
  sourcePage = 'https://developing-country.org/data/electricity-generation-quarter-hourly'
  inputSha256 = (Get-FileHash -LiteralPath $InputPath).Hash
  dateFilter = 'report_date=2026-11-08 through 2026-12-08, inclusive, comma-separated'
  availabilityAudit = 'NSO export provides observation clocks; PUCSL primary records expose reportTimestamp, plant ID and MW. No per-profile publication timestamps were found. The NSO distributor snapshot metadata was refreshed after the decision cutoffs.'
  targetPeriod = '2026-11-25 through 2026-12-08'
  cutoff = '18:00 Sri Lanka time on the preceding day'
  timestampConvention = 'Treat NSO clock values as SLST and interval-ending, consistent with prior PUCSL scoring. Use actual readings from 07:15 through 21:00. Exclude battery power, keep signed net wind and normalize negligible non-wind negative roundoff to zero.'
  job = @{ powerKw = 25; durationHours = 4; usualStartHour = 17; earliestStartHour = 7; latestFinishHour = 21 }
  verifiedModelDays = 0
  holdFallback = @{ days = $results.Count; meanObservedChangeKwh = 0; shifts = 0; harmfulShifts = 0
    missedOpportunityDays = $missed; missedAtLeast4KwhDays = $material
    meanMissedOpportunityKwh = $gap.Average; totalMissedOpportunityKwh = $gap.Sum }
  observedDays = $results
} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $OutputPath -Encoding utf8
Get-Content -Raw -LiteralPath $OutputPath | ConvertFrom-Json | Select-Object -ExpandProperty holdFallback

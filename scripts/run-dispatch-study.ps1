param([string]$RetrospectiveCsv)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$study = Join-Path $root 'data/research/dispatch-study'
New-Item -ItemType Directory -Force $study | Out-Null
$api = 'https://explore.developing-country.org/api/tables/electricity-generation-quarter-hourly.csv'
$columns = 'major_hydro_mw','minihydro_mw','coal_mw','thermal_oil_mw','wind_mw','solar_mw','biomass_mw'
$culture = [Globalization.CultureInfo]::InvariantCulture
$slstOffset = [timespan]::FromMinutes(330)
$today = [DateTimeOffset]::UtcNow.ToOffset($slstOffset)
$cutoff = [DateTimeOffset]::new($today.Date.AddHours(18), $slstOffset)
$target = $today.Date.AddDays(1).ToString('yyyy-MM-dd')
$training = Join-Path $root 'data/research/forecast-followup.json'
$ledger = Join-Path $study "$target.recommendation.json"
$frozenEntry = Join-Path $PSScriptRoot 'dispatch-study-frozen.mjs'
$modelEntry = if (Test-Path -LiteralPath $frozenEntry) { $frozenEntry } else {
  Join-Path $PSScriptRoot 'backtest-weather.mjs'
}

function Save-Json($value, [string]$path, [switch]$Immutable) {
  $pending = "$path.$PID.pending"
  $value | ConvertTo-Json -Depth 16 | Set-Content -LiteralPath $pending -Encoding utf8
  try { Move-Item -LiteralPath $pending -Destination $path -Force:(!$Immutable) }
  finally { Remove-Item -LiteralPath $pending -ErrorAction SilentlyContinue }
}

function Get-ModelManifest {
  $files = @(
    'scripts/backtest-weather.mjs', 'scripts/forecast-followup.mjs', 'schedule.mjs',
    'decision-policy.mjs', 'data/fossil-share-dec-2024.json', 'data/research/march-2025-dispatch.json'
  ) + @(Get-ChildItem (Join-Path $root 'data/raw') -Filter '15-Minutes-Report*.json' |
    Sort-Object Name | ForEach-Object { 'data/raw/' + $_.Name })
  return @($files | ForEach-Object {
    $path = if ($_ -eq 'scripts/backtest-weather.mjs') { $modelEntry } else { Join-Path $root $_ }
    "$_ $((Get-FileHash -LiteralPath $path).Hash)"
  })
}

function Get-Dispatch([string[]]$dates, [string]$destination) {
  $url = "${api}?report_date=$($dates -join ',')"
  curl.exe -4 --fail --silent --show-error --retry 1 --max-time 35 $url -o $destination
  if ($LASTEXITCODE -ne 0) { throw 'NSO dispatch download failed' }
  return $url
}

function Get-Profiles([string]$csv) {
  $profiles = @{}
  $actual = @{}
  $observations = Import-Csv -LiteralPath $csv | Group-Object report_date
  foreach ($day in $observations) {
    $slots = @{}
    foreach ($row in $day.Group) {
      $stamp = [datetime]::ParseExact($row.timestamp, 'yyyy-MM-dd HH:mm:ss', $culture)
      if ($stamp.ToString('yyyy-MM-dd') -ne $day.Name -or $stamp.ToString('HH:mm') -ne $row.time -or
          $stamp.Second -ne 0 -or $stamp.Minute % 15 -ne 0) { throw "Inconsistent timestamp for $($day.Name)" }
      $minute = [int]$stamp.TimeOfDay.TotalMinutes
      if ($minute -lt 15 -or $minute -gt 1260) { continue }
      if ($slots.ContainsKey($minute)) { throw "Duplicate slot for $($day.Name) at $minute" }
      $total = $coal = $oil = 0.0
      $valid = $true
      foreach ($name in $columns) {
        $value = 0.0
        if (![double]::TryParse($row.$name, [Globalization.NumberStyles]::Float, $culture, [ref]$value) -or
            ![double]::IsFinite($value) -or ($name -ne 'wind_mw' -and $value -lt -1e-9)) {
          $valid = $false
          break
        }
        if ($name -ne 'wind_mw') { $value = [math]::Max($value, 0) }
        $total += $value
        if ($name -eq 'coal_mw') { $coal = $value }
        if ($name -eq 'thermal_oil_mw') { $oil = $value }
      }
      if ($valid -and $total -gt 0 -and $coal + $oil -le $total) {
        $slots[$minute] = @{ fossil = $coal + $oil; total = $total }
      }
    }
    $ratios = foreach ($hour in 0..20) {
      $block = @(1..4 | ForEach-Object { $slots[$hour * 60 + 15 * $_] } | Where-Object { $_ })
      if ($block.Count -eq 4) {
        ($block.fossil | Measure-Object -Sum).Sum / ($block.total | Measure-Object -Sum).Sum
      } else { Write-Output $null }
    }
    $observed = foreach ($hour in 0..20) {
      $block = @(1..4 | ForEach-Object { $slots[$hour * 60 + 15 * $_] } | Where-Object { $_ })
      if ($block.Count -eq 4) {
        ($block | ForEach-Object { $_.fossil / $_.total } | Measure-Object -Average).Average
      } else { Write-Output $null }
    }
    if ($ratios.Count -eq 21 -and $null -notin $ratios) { $profiles[$day.Name] = @($ratios) }
    if ($observed.Count -eq 21 -and $null -notin $observed[7..20]) { $actual[$day.Name] = @($observed) }
  }
  return @{ profiles = $profiles; actual = $actual }
}

function Invoke-Models($inputData) {
  $temp = Join-Path $study ("model-input-$PID.json")
  try {
    Save-Json $inputData $temp
    $response = & node --preserve-symlinks --preserve-symlinks-main $modelEntry --decision-input $temp
    if ($LASTEXITCODE -ne 0) { throw 'The frozen model replay failed' }
    return ($response | ConvertFrom-Json -AsHashtable)
  } finally { Remove-Item -LiteralPath $temp -ErrorAction SilentlyContinue }
}

function Score-Start($hours, [int]$start) {
  return 25 * ($hours[$start..($start+3)] | Measure-Object -Sum).Sum
}

if ($RetrospectiveCsv) {
  $series = Get-Profiles $RetrospectiveCsv
  $dates = 0..13 | ForEach-Object { ([datetime]'2026-11-25').AddDays($_).ToString('yyyy-MM-dd') }
  $comparison = Invoke-Models @{ profiles = $series.profiles; actualProfiles = $series.actual; dates = @($dates) }
  Save-Json @{ assumption = 'Required lagged NSO dispatch from two or more days earlier was available before cutoff. Publication times are unverified.'
    targetDates = @($dates); csvSha256 = (Get-FileHash -LiteralPath $RetrospectiveCsv).Hash; comparison = $comparison } (Join-Path $study 'retrospective.json')
  return $comparison
}

$capturePath = Join-Path $study "$target.capture.json"
$raw = Join-Path $study "$target.csv"
$modelManifest = Join-Path $study 'model-manifest.json'
$currentManifest = Get-ModelManifest
if (!(Test-Path -LiteralPath $modelManifest)) {
  Save-Json @{ files=$currentManifest } $modelManifest -Immutable
}
$recordedManifest = Get-Content -Raw -LiteralPath $modelManifest | ConvertFrom-Json
if (!(Test-Path -LiteralPath $ledger)) {
  $status = 'abstained'
  $reason = $null
  $forecasts = $null
  $capture = $null
  try {
    if (!(Test-Path -LiteralPath $capturePath)) {
      if ([DateTimeOffset]::UtcNow -ge $cutoff) { throw 'No snapshot was captured before the cutoff' }
      $dates = 2..8 | ForEach-Object { ([datetime]$target).AddDays(-$_).ToString('yyyy-MM-dd') }
      $download = "$raw.$PID.partial"
      try {
        $url = Get-Dispatch $dates $download
        $received = [DateTimeOffset]::UtcNow
        if ($received -ge $cutoff) { throw 'Dispatch download completed after the cutoff' }
        Move-Item -LiteralPath $download -Destination $raw
        Save-Json @{ date=$target; cutoff=$cutoff.ToString('o'); capturedAt=$received.ToString('o')
          request=$url; sha256=(Get-FileHash -LiteralPath $raw).Hash } $capturePath -Immutable
      } finally { Remove-Item -LiteralPath $download -ErrorAction SilentlyContinue }
    }
    $capture = Get-Content -Raw -LiteralPath $capturePath | ConvertFrom-Json -AsHashtable
    if ($capture.date -ne $target -or [DateTimeOffset]$capture.capturedAt -ge $cutoff -or
        $capture.sha256 -ne (Get-FileHash -LiteralPath $raw).Hash) { throw 'Snapshot provenance check failed' }
    if ([DateTimeOffset]::UtcNow -ge $cutoff) { throw 'Recommendations were not issued before the cutoff' }
    if (($currentManifest -join "`n") -ne ($recordedManifest.files -join "`n")) {
      throw 'Frozen model or training inputs changed; the study requires the original model files'
    }
    $series = Get-Profiles $raw
    $forecasts = Invoke-Models @{ profiles = $series.profiles; dates = @($target) }
    if ($forecasts.eligibleDays -eq 0) { throw $forecasts.reason }
    if ([DateTimeOffset]::UtcNow -ge $cutoff) { throw 'Recommendations were not issued before the cutoff' }
    $status = 'issued'
  } catch {
    $reason = $_.Exception.Message
  }
  $baseline = @{ start = 17; forecastChangeKwh = $null }
  $models = if ($status -eq 'issued') {
    @{ hourly = $forecasts.hourly.decisions[0]; direct = $forecasts.direct.decisions[0] }
  } else { @{ hourly = $baseline; direct = $baseline } }
  Save-Json @{ date=$target; status=$status; reason=$reason; cutoff=$cutoff.ToString('o')
    loggedAt=[DateTimeOffset]::UtcNow.ToString('o'); capture=$capture; models=$models
    trainingReportSha256=(Get-FileHash -LiteralPath $training).Hash
    modelManifestSha256=(Get-FileHash -LiteralPath $modelManifest).Hash } $ledger -Immutable
}

$records = @(Get-ChildItem $study -Filter '*.recommendation.json' | ForEach-Object {
  Get-Content -Raw -LiteralPath $_.FullName | ConvertFrom-Json -AsHashtable
})
$pending = @($records | Where-Object {
  [datetime]$_.date -lt $today.Date -and !(Test-Path -LiteralPath (Join-Path $study "$($_.date).score.json"))
})
for ($i = 0; $i -lt $pending.Count; $i += 31) {
  $batch = @($pending | Select-Object -Skip $i -First 31)
  $temp = Join-Path $study ("actual-$PID.partial")
  try {
    $url = Get-Dispatch @($batch.date) $temp
    $outcomes = Get-Profiles $temp
    foreach ($record in $batch) {
      $hours = $outcomes.actual[$record.date]
      if (!$hours) { continue }
      $baseline = Score-Start $hours 17
      $best = (7..17 | ForEach-Object { Score-Start $hours $_ } | Measure-Object -Minimum).Minimum
      $results = @{}
      foreach ($name in 'hourly','direct') {
        $start = $record.models[$name].start
        $value = Score-Start $hours $start
        $results[$name] = @{ start=$start; observedChangeKwh=$value-$baseline; harmfulShift=$value-$baseline -gt 1e-7
          missedOpportunity=$start -eq 17 -and $baseline-$best -gt 1e-7
          missedAtLeast4Kwh=$start -eq 17 -and $baseline-$best -ge 4; regretKwh=$value-$best }
      }
      Save-Json @{ date=$record.date; status=$record.status; source=$url; retrievedAt=[DateTimeOffset]::UtcNow.ToString('o')
        sourceSha256=(Get-FileHash -LiteralPath $temp).Hash; eligibleHours=$hours[7..20]
        baselineKwh=$baseline; bestKwh=$best; models=$results } (Join-Path $study "$($record.date).score.json") -Immutable
    }
  } catch {
    Write-Warning "Actual dispatch scoring will retry: $($_.Exception.Message)"
  } finally { Remove-Item -LiteralPath $temp -ErrorAction SilentlyContinue }
}
$scores = @(Get-ChildItem $study -Filter '*.score.json' | ForEach-Object {
  Get-Content -Raw -LiteralPath $_.FullName | ConvertFrom-Json -AsHashtable
})
$summary = @{}
foreach ($subset in 'allLogged','modelIssued') {
  $eligible = if ($subset -eq 'modelIssued') { @($scores | Where-Object status -eq 'issued') } else { $scores }
  $metrics = @{}
  foreach ($name in 'hourly','direct') {
    $outcome = @($eligible | ForEach-Object { $_.models[$name] })
    $metrics[$name] = @{ meanObservedChangeKwh=($outcome.observedChangeKwh | Measure-Object -Average).Average
      harmfulShifts=@($outcome | Where-Object harmfulShift).Count
      missedOpportunityDays=@($outcome | Where-Object missedOpportunity).Count
      missedAtLeast4KwhDays=@($outcome | Where-Object missedAtLeast4Kwh).Count
      meanRegretKwh=($outcome.regretKwh | Measure-Object -Average).Average }
  }
  $summary[$subset] = @{ scoredDays=@($eligible).Count; models=$metrics }
}
Save-Json @{ loggedDays=$records.Count; scoredDays=$scores.Count; results=$summary } (Join-Path $study 'summary.json')
Get-Content -Raw -LiteralPath $ledger

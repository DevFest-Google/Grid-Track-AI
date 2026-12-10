param(
    [datetime]$Start = '2024-07-01',
    [datetime]$End = '2025-02-28'
)

$root = Join-Path $PSScriptRoot '../data/raw/weather-runs'
New-Item -ItemType Directory -Force -Path $root | Out-Null
0..(($End.Date - $Start.Date).Days) | ForEach-Object -Parallel {
    $date = ($using:Start).Date.AddDays($_)
    $run = $date.AddDays(-1).ToString("yyyy-MM-dd'T'00:00")
    $file = Join-Path $using:root ($date.ToString('yyyy-MM-dd') + '.json')
    if (Test-Path -LiteralPath $file) { return }
    $url = 'https://single-runs-api.open-meteo.com/v1/forecast?latitude=8.98,6.12&longitude=79.91,81.12' +
        "&run=$run&models=ecmwf_ifs&forecast_hours=48&hourly=shortwave_radiation,wind_speed_100m&wind_speed_unit=ms"
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            $response = Invoke-WebRequest -Uri $url -TimeoutSec 20
            $data = $response.Content | ConvertFrom-Json
            if ($data.Count -ne 2 -or $data[0].hourly.time.Count -ne 48 -or $data[1].hourly.time.Count -ne 48) {
                throw "Expected two complete site responses for $run."
            }
            [IO.File]::WriteAllText($file, $response.Content)
            return
        } catch {
            if ($attempt -eq 3) { Write-Warning "$run failed: $_" }
            else { Start-Sleep -Seconds (2 * $attempt) }
        }
    }
} -ThrottleLimit 3

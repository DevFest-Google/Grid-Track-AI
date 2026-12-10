$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '../data/raw'
New-Item -ItemType Directory -Force -Path $root | Out-Null
$reports = @(
    '2024/08/15-Minutes-Report-July-2024-31.xlsx'
    '2024/09/15-Minutes-Report-Aug-2024-31-Aug.xlsx'
    '2024/10/15-Minutes-Report-Sept-2024-30.xlsx'
    '2024/11/15-Minutes-Report-Oct-2024-31.xlsx'
    '2024/12/15-Minutes-Report-Nov-2024-30.xlsx'
    '2025/02/15-Minutes-Report-Jan-2025-31.xlsx'
    '2025/03/15-Minutes-Report-Feb-2025-_web-upload.xlsx'
)
foreach ($report in $reports) {
    $path = Join-Path $root (Split-Path $report -Leaf)
    if (!(Test-Path -LiteralPath $path)) {
        Invoke-WebRequest -Uri ('https://www.pucsl.gov.lk/wp-content/uploads/' + $report) -OutFile $path -TimeoutSec 30
    }
    & (Join-Path $PSScriptRoot 'export-pucsl.ps1') -InputPath $path -OutputPath ([IO.Path]::ChangeExtension($path, '.json')) -SkipInvalidDays
}

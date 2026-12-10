param(
    [string]$InputPath = (Join-Path $PSScriptRoot '../PUCSL-15-Minutes-Report-Dec-2024.xlsx'),
    [string]$OutputPath = (Join-Path $PSScriptRoot '../data/fossil-share-dec-2024.json'),
    [switch]$SkipInvalidDays,
    [switch]$UseDatedTabNames
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$workbook = [IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $InputPath).Path)
$invariant = [Globalization.CultureInfo]::InvariantCulture

function Read-WorkbookXml([string]$EntryName) {
    $reader = [IO.StreamReader]::new($workbook.GetEntry($EntryName).Open())
    try { [xml]$reader.ReadToEnd() }
    finally { $reader.Dispose() }
}

function Get-CellValue($Cell) {
    if ($Cell.t -eq 's') { $sharedStrings[[int]$Cell.v] }
    else { $Cell.v }
}

function Get-IntervalValues($Row) {
    $Row.c | Where-Object r -Match '^(?:[B-Z]|[AB][A-Z]|C[A-S])\d+$' |
        ForEach-Object { Get-CellValue $_ }
}

try {
    $sharedStrings = @((Read-WorkbookXml 'xl/sharedStrings.xml').sst.si |
        ForEach-Object InnerText)
    $daySheets = (Read-WorkbookXml 'xl/workbook.xml').workbook.sheets.sheet
    if ($daySheets.Count -lt 1) { throw 'Workbook has no dispatch worksheets.' }
    $labels = @('Coal', 'Oil- CEB owned', 'Oil-IPP owned', 'Total MW ****')
    $seen = [Collections.Generic.HashSet[datetime]]::new()
    $results = foreach ($day in 1..$daySheets.Count) {
        try {
        $sheet = Read-WorkbookXml "xl/worksheets/sheet$day.xml"
        $rows = $sheet.worksheet.sheetData.row
        if ($UseDatedTabNames) {
            $date = [datetime]::ParseExact($daySheets[$day - 1].name.Trim(), 'dd-MM-yyyy', $invariant)
        } else {
            $dateCell = $rows[0].c | Where-Object r -EQ 'I1'
            if ($null -eq $dateCell) { throw "Missing date metadata in worksheet $day." }
            $date = [datetime]::FromOADate([double](Get-CellValue $dateCell)).Date
        }
        if ($date.Year -lt 2000 -or $seen.Contains($date)) { throw "Invalid or duplicate date in worksheet ${day}: $date." }
        $times = @(Get-IntervalValues $rows[1])
        if ($times.Count -ne 96) { throw "Expected 96 timestamps in $date." }
        for ($index = 0; $index -lt 96; $index++) {
            $minutes = (($index + 1) * 15) % 1440
            $time = $times[$index]
            if ($time.Contains(':')) {
                $parts = $time.Split(':')
                $reportedMinutes = [int]$parts[0] * 60 + [int]$parts[1]
            } else {
                $reportedMinutes = [math]::Round([double]::Parse($time, $invariant) * 1440)
            }
            if ($reportedMinutes -ne $minutes) { throw "Unexpected interval label '$time' in $date." }
        }
        $series = @{}
        foreach ($row in $rows) {
            $label = Get-CellValue $row.c[0]
            if ($label -notin $labels) { continue }
            if ($series.ContainsKey($label)) { throw "Duplicate row '$label' in $date." }
            $values = @(Get-IntervalValues $row)
            if ($values.Count -ne 96) { throw "Expected 96 values for '$label' in $date." }
            $series[$label] = @($values | ForEach-Object { [double]::Parse($_, $invariant) })
        }
        if ($series.Count -ne $labels.Count) { throw "Missing dispatch rows in $date." }

        # Treat the first four quarter-hours as the 00:00–01:00 window.
        # The final 00:00 column closes the report date.
        $shares = foreach ($hour in 0..23) {
            $fossil = 0.0
            $total = 0.0
            foreach ($slot in (4 * $hour)..(4 * $hour + 3)) {
                $reportedTotal = $series[$labels[3]][$slot]
                $reportedFossil = $series[$labels[0]][$slot] + $series[$labels[1]][$slot] +
                    $series[$labels[2]][$slot]
                if ($reportedTotal -le 0 -or $reportedFossil -lt 0 -or $reportedFossil -gt $reportedTotal) {
                    throw "Invalid aggregate fossil share in $date at slot $slot."
                }
                $total += $reportedTotal
                $fossil += $reportedFossil
            }
            [math]::Round($fossil / $total, 8)
        }
        [void]$seen.Add($date)
        [ordered]@{ date = $date.ToString('yyyy-MM-dd', $invariant); shares = @($shares) }
        } catch {
            if (!$SkipInvalidDays) { throw }
            Write-Warning "Skipped worksheet $day of ${InputPath}: $_"
        }
    }
    ConvertTo-Json -InputObject @($results) -Depth 4 | Set-Content -LiteralPath $OutputPath -Encoding utf8
} finally {
    $workbook.Dispose()
}

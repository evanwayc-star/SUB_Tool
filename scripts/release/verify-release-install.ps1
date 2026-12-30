[CmdletBinding()]
param(
  [string]$RepositoryRoot = '',
  [string]$ProductName = 'SUB Tool',
  [switch]$AllowUninstalled
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($RepositoryRoot)) {
  $RepositoryRoot = Join-Path $PSScriptRoot '..\..'
}

function Normalize-PathForComparison([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
  return [IO.Path]::GetFullPath($Path.Replace('/', '\')).TrimEnd('\')
}

function Test-PathInside([string]$Candidate, [string]$Parent) {
  $normalizedCandidate = Normalize-PathForComparison $Candidate
  if (-not $normalizedCandidate) { return $false }

  return $normalizedCandidate.Equals($Parent, [StringComparison]::OrdinalIgnoreCase) -or
    $normalizedCandidate.StartsWith("$Parent\", [StringComparison]::OrdinalIgnoreCase)
}

$repository = Normalize-PathForComparison $RepositoryRoot
$manifestPath = Join-Path $repository 'package.json'
$expectedVersion = $null
if (Test-Path -LiteralPath $manifestPath) {
  $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $expectedVersion = [string]$manifest.version
}

$uninstallRoots = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)
$shortcutRoots = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
  (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs')
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }

$violations = [System.Collections.Generic.List[string]]::new()
$matchedEntries = [System.Collections.Generic.List[object]]::new()

foreach ($root in $uninstallRoots) {
  if (-not (Test-Path -LiteralPath $root)) { continue }

  Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue | ForEach-Object {
    $entry = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
    if ($entry.DisplayName -notlike "$ProductName*") { return }
    $matchedEntries.Add($entry)

    foreach ($field in 'InstallLocation', 'DisplayIcon', 'UninstallString', 'QuietUninstallString') {
      $value = [string]$entry.$field
      if ($value -and $value.IndexOf($repository, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $violations.Add("解除安裝資訊 $($_.PSChildName) 的 $field 指向原始碼目錄：$value")
      }
    }
  }
}

$shell = New-Object -ComObject WScript.Shell
foreach ($root in $shortcutRoots) {
  Get-ChildItem -LiteralPath $root -Filter "$ProductName*.lnk" -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
    $target = $shell.CreateShortcut($_.FullName).TargetPath
    if (Test-PathInside $target $repository) {
      $violations.Add("捷徑 $($_.FullName) 指向原始碼目錄：$target")
    }
  }
}

$defaultInstallDir = Join-Path $env:ProgramFiles $ProductName
$installedExe = Join-Path $defaultInstallDir "$ProductName.exe"
if (-not $AllowUninstalled) {
  if (-not (Test-Path -LiteralPath $installedExe)) {
    $violations.Add("找不到正式安裝檔：$installedExe（若僅檢查環境無汙染請加 -AllowUninstalled）")
  } else {
    if ($expectedVersion) {
      $rawFileVer = [string](Get-Item -LiteralPath $installedExe).VersionInfo.ProductVersion
      if ($rawFileVer -and -not $rawFileVer.StartsWith($expectedVersion, [StringComparison]::OrdinalIgnoreCase)) {
        $violations.Add("已安裝執行檔版號 ($rawFileVer) 與 package.json ($expectedVersion) 不符")
      }
      if ($matchedEntries.Count -gt 0) {
        $hasMatchingDisplayVer = $matchedEntries | Where-Object { [string]$_.DisplayVersion -eq $expectedVersion }
        if (-not $hasMatchingDisplayVer) {
          $foundVers = ($matchedEntries | ForEach-Object { $_.DisplayVersion }) -join ', '
          $violations.Add("登錄檔 DisplayVersion ($foundVers) 與 package.json ($expectedVersion) 不符")
        }
      }
    }
    foreach ($requiredRel in @(
      'resources\app.asar',
      'resources\app.asar.unpacked\electron\ffmpeg\ffmpeg.exe',
      'resources\app.asar.unpacked\electron\mpv\mpv.exe',
      'resources\card-vision\subtool-card-vision.exe',
      'resources\frame-ocr\paddle'
    )) {
      $fullReq = Join-Path $defaultInstallDir $requiredRel
      if (-not (Test-Path -LiteralPath $fullReq)) {
        $violations.Add("正式安裝目錄缺少必要資源：$fullReq")
      }
    }
  }
}

if ($violations.Count -gt 0) {
  Write-Error ("發版安裝安全檢查失敗：`n- " + ($violations -join "`n- ") + "`n不可用正式 NSIS 安裝器的 /D 參數安裝到原始碼工作區；請以正規安裝或解除安裝修復後再發布。")
  exit 1
}

Write-Output "發版安裝安全檢查通過：$ProductName v$expectedVersion 安裝路徑、資源完整性與捷徑隔離均正常。"

param(
    [ValidateSet("check", "build", "dev", "release")]
    [string]$Mode = "build"
)

$ErrorActionPreference = "Stop"

$vsRoot = "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools"
$vcRoot = Get-ChildItem (Join-Path $vsRoot "VC\Tools\MSVC") -Directory |
    Sort-Object Name -Descending | Select-Object -First 1
if (-not $vcRoot) { throw "MSVC toolchain not found" }

$sdkRoot = "C:\Program Files (x86)\Windows Kits\10"
$sdkVer = Get-ChildItem (Join-Path $sdkRoot "Include") -Directory |
    Sort-Object Name -Descending | Select-Object -First 1
if (-not $sdkVer) { throw "Windows SDK not found" }

$vc = $vcRoot.FullName
$sdk = $sdkVer.FullName
$sdkName = $sdkVer.Name

$env:PATH = "$vc\bin\Hostx64\x64;$sdkRoot\bin\$sdkName\x64;$env:USERPROFILE\.cargo\bin;$env:PATH"
$env:INCLUDE = "$vc\include;$sdk\um;$sdk\ucrt;$sdk\shared;$sdk\winrt"
$env:LIB = "$vc\lib\x64;$sdkRoot\Lib\$sdkName\um\x64;$sdkRoot\Lib\$sdkName\ucrt\x64"

# Rust 工具链 / 缓存全部走 D 盘（用户环境变量已设，这里在进程内兜底）
$cacheRoot = Join-Path (Split-Path $PSScriptRoot -Parent) "_cache"
$env:CARGO_HOME  = "$cacheRoot\.cargo"
$env:RUSTUP_HOME = "$cacheRoot\.rustup"

Push-Location $PSScriptRoot
try {
    switch ($Mode) {
        "check" {
            Push-Location (Join-Path $PSScriptRoot "src-tauri")
            try { cargo check } finally { Pop-Location }
        }
        "build" { npx tauri build }
        "release" { npx tauri build --no-bundle }
        "dev"   { npx tauri dev }
    }
}
finally {
    Pop-Location
}

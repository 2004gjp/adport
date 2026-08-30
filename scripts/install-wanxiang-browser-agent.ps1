[CmdletBinding()]
param(
    [string]$ExtensionPath = (Join-Path $PSScriptRoot '..\packages\wanxiang\browser-agent'),
    [string]$AdportHome = $(if ($env:ADPORT_HOME) { $env:ADPORT_HOME } else { Join-Path $env:LOCALAPPDATA 'AdPort' })
)

$ErrorActionPreference = 'Stop'
$resolvedExtension = [System.IO.Path]::GetFullPath($ExtensionPath)
$resolvedHome = [System.IO.Path]::GetFullPath($AdportHome)
$secretDirectory = Join-Path $resolvedHome 'wanxiang'
$secretPath = Join-Path $secretDirectory 'bridge-secret'
$generatedConfig = Join-Path $resolvedExtension 'generated-config.js'

if (-not (Test-Path -LiteralPath (Join-Path $resolvedExtension 'manifest.json') -PathType Leaf)) {
    throw "扩展目录无效：$resolvedExtension"
}
[System.IO.Directory]::CreateDirectory($secretDirectory) | Out-Null

if (-not (Test-Path -LiteralPath $secretPath -PathType Leaf)) {
    $bytes = [byte[]]::new(32)
    [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
    $secret = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    try {
        $stream = [System.IO.File]::Open($secretPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        try {
            $writer = [System.IO.StreamWriter]::new($stream, $utf8NoBom)
            try { $writer.WriteLine($secret) } finally { $writer.Dispose() }
        } finally {
            if ($stream) { $stream.Dispose() }
        }
    } catch [System.IO.IOException] {
        if (-not (Test-Path -LiteralPath $secretPath -PathType Leaf)) { throw }
    }
}

$secret = [System.IO.File]::ReadAllText($secretPath).Trim()
if ($secret.Length -lt 32) { throw "共享密钥文件无效：$secretPath" }
$configText = @"
globalThis.ADPORT_WANXIANG_AGENT_CONFIG = Object.freeze({
  bridgeUrl: "ws://127.0.0.1:17772",
  agentId: "wanxiang-chrome-local",
  sharedSecret: "$secret",
  writeEnabled: false,
});
"@
[System.IO.File]::WriteAllText($generatedConfig, $configText, [System.Text.UTF8Encoding]::new($false))

Write-Host "万相台 Browser Agent 已配置为只读模式。"
Write-Host "扩展目录：$resolvedExtension"
Write-Host "AdPort 数据目录：$resolvedHome"
Write-Host "共享密钥：已创建或复用（不显示内容）"

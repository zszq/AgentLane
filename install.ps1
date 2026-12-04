[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
    [string]$ProjectPath = (Join-Path $PSScriptRoot 'workspace'),
    [ValidateSet('read-only','workspace-write')][string]$MaxMode = 'read-only',
    [string]$WriteTarget,
    [string]$CapabilityPolicy,
    [string]$CodexHome,
    [string]$CodexPath,
    [switch]$PrepareOnly,
    [switch]$ReplaceExisting
)
$ErrorActionPreference = 'Stop'
$relayRoot = $PSScriptRoot
$hasWriteTarget = $PSBoundParameters.ContainsKey('WriteTarget')
if ($MaxMode -eq 'workspace-write' -and [string]::IsNullOrWhiteSpace($WriteTarget)) {
    throw 'workspace-write 需要用 -WriteTarget 指定唯一可写的现有项目内文件。'
}
if ($MaxMode -eq 'read-only' -and $hasWriteTarget) {
    throw 'read-only 不能指定 -WriteTarget。'
}
if (-not (Test-Path -LiteralPath $ProjectPath)) {
    if ($MaxMode -eq 'workspace-write' -or $ProjectPath -ne (Join-Path $PSScriptRoot 'workspace')) { throw '指定的 Agent 工作目录不存在。' }
    New-Item -ItemType Directory -Path $ProjectPath | Out-Null
}
$nodeCommand = (Get-Command node.exe -ErrorAction Stop).Source
if (-not $CodexPath) {
    $codexCommand = Get-Command codex.exe -ErrorAction SilentlyContinue
    if ($codexCommand) { $CodexPath = $codexCommand.Source }
    else {
        # Desktop Codex is not always added to an ordinary terminal's PATH.
        $codexBin = Join-Path $env:LOCALAPPDATA 'OpenAI/Codex/bin'
        $codexCandidates = @(Get-ChildItem -LiteralPath $codexBin -Directory -ErrorAction SilentlyContinue | ForEach-Object {
            $candidate = Join-Path $_.FullName 'codex.exe'
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { $candidate }
        })
        if ($codexCandidates.Count -eq 1) { $CodexPath = $codexCandidates[0] }
        elseif ($codexCandidates.Count -gt 1) { throw '找到多个 Codex 版本，请用 -CodexPath 指定要使用的 codex.exe 完整路径。' }
        else { throw '未找到 Codex，请用 -CodexPath 指定已安装 codex.exe 的完整路径。' }
    }
}
Write-Output ("使用本地 Codex：{0}" -f $CodexPath)
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { $compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework/v4.0.30319/csc.exe' }
if (-not (Test-Path -LiteralPath $compiler)) { throw '需要 Windows .NET Framework C# 编译器。' }

$configureArgs = @((Join-Path $relayRoot 'scripts/configure.mjs'), $ExtensionId, $ProjectPath, $CodexPath, $MaxMode)
if ($hasWriteTarget) { $configureArgs += $WriteTarget }
if ($PSBoundParameters.ContainsKey('CapabilityPolicy')) { $configureArgs += @('--capability-policy', (Resolve-Path -LiteralPath $CapabilityPolicy).Path) }
if ($PSBoundParameters.ContainsKey('CodexHome')) { $configureArgs += @('--codex-home', (Resolve-Path -LiteralPath $CodexHome).Path) }
& $nodeCommand @configureArgs
if ($LASTEXITCODE -ne 0) { throw 'AgentLane 配置失败。' }
& $compiler /nologo /target:exe /optimize+ ("/out:" + (Join-Path $relayRoot 'native/AgentLaneHost.exe')) (Join-Path $relayRoot 'native/Launcher.cs')
if ($LASTEXITCODE -ne 0) { throw '本地启动程序编译失败。' }

$manifestPath = Join-Path $relayRoot 'native/host-manifest.json'
if ($PrepareOnly) {
    Write-Output "已生成本地程序与配置，未注册 Chrome：$manifestPath"
    return
}
$registryPath = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.agentlane.codex.v08'
if (Test-Path -LiteralPath $registryPath) {
    $previous = (Get-Item -LiteralPath $registryPath).GetValue('')
    if ($previous -and $previous -ne $manifestPath -and -not $ReplaceExisting) { throw "已有另一份 AgentLane 注册：$previous。请先从原位置卸载，或使用 -ReplaceExisting 切换到当前目录。" }
}
New-Item -Path $registryPath -Force | Out-Null
Set-Item -LiteralPath $registryPath -Value $manifestPath
Write-Output 'AgentLane 0.8 本地主机已注册。在 Chrome 侧栏连接本地工具，核对当前项目及权限。'

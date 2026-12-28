#requires -Version 5.1
<#
.SYNOPSIS
  在隔离临时副本中对指定已构建 dsh 宿主执行两包完整兼容门禁。
.DESCRIPTION
  固定流程：
  1. 校验 HarnessRoot/package.json 并输出宿主 version/engines.node；用宿主自带
     semver 判定当前 Node 是否满足 engines.node；定位 pnpm CLI 的 js 入口。
  2. 从宿主读取 react/react-dom/@types/react/@types/react-dom 精确版本，创建
     GUID 命名的仓库副本（排除 .git/、node_modules/、deepseek-harness/、
     .superpowers/、各包 lib/ 与构建缓存）后，把这四个版本写入副本根
     package.json 的 pnpm.overrides；锁文件仅在副本内更新。
  3. 在副本内建立指向 HarnessRoot 的 deepseek-harness Junction，并确认宿主已构建
     （packages/core/agent/package.json 与 lib/index.js 存在）。
  4. 在副本用本次选定的 Node 直接执行 pnpm CLI js（& Node <pnpm.cjs>），并把该
     Node 目录前置 PATH 供 pnpm 子进程；随后依次执行 usage bundle/test/typecheck 与
     toolkit test/typecheck/bundle；每个原生命令检查退出码，失败立即非零退出。
  5. 产物级检查：两包 Node 产物动态 import() 必须成功；两包 lib/client.js 必须
     通过包根 require 引用 primitives，且不得引用 primitives/client 子路径。
  6. finally 只删除本次 GUID 副本。清理前先单独摘除所有 junction/symlink，
     绝不跟随链接进入 HarnessRoot 或其他目录。

  安全约束：本脚本不修改原工作区与 HarnessRoot，不执行 git commit/push/publish，
  不启动长期 Web 服务。React overrides 与 lockfile 更新只发生在本次临时副本。
.EXAMPLE
  powershell -File scripts/compat-check.ps1 -HarnessRoot D:\work\github\dsh\dsh-agent-toolkit\deepseek-harness
.EXAMPLE
  powershell -File scripts/compat-check.ps1 -HarnessRoot C:\Users\Eson\AppData\Local\Temp\opencode\deepseek-harness-0.3.0-rc.1-src
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$HarnessRoot
)

$ErrorActionPreference = 'Stop'

$SourceRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$WorkDir = $null
$WorkId = $null
$PnpmExe = $null
$PnpmCli = $null
$NodeExe = $null
$PathBeforeGate = $null

$ExcludedTopLevel = @('.git', 'node_modules', 'deepseek-harness', '.superpowers')
$ExcludedDirectoryNames = @(
  'node_modules', '.git', '.turbo', '.vite', '.cache', '.pnpm-store', 'dist', 'coverage'
)

# 两个脚本只通过环境变量接收数据（range、semver 文件 URL、import 目标），
# 避免 PowerShell 5.1 与 Node 之间的 argv 转义差异。
$NodeEnginesScript = @'
const { pathToFileURL } = require('node:url');
const range = process.env.DSH_COMPAT_NODE_RANGE;
const semverUrl = process.env.DSH_COMPAT_SEMVER_URL;
import(semverUrl).then((module) => {
  const semver = module.default && module.default.satisfies ? module.default : module;
  process.stdout.write(semver.satisfies(process.versions.node, range) ? 'SATISFIED' : 'UNSATISFIED');
}, (error) => {
  console.error('SEMVER_IMPORT_FAILED: ' + (error && error.stack ? error.stack : error));
  process.exit(2);
});
'@

$NodeImportScript = @'
const { pathToFileURL } = require('node:url');
const target = process.env.DSH_COMPAT_IMPORT_TARGET;
import(pathToFileURL(target).href).then(() => {
  process.stdout.write('IMPORT_OK');
}, (error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
'@

function Assert-ExistingPath {
  param(
    [string]$Path,
    [ValidateSet('Leaf', 'Container')][string]$Kind,
    [string]$Message
  )
  if (-not (Test-Path -LiteralPath $Path -PathType $Kind)) {
    throw "$Message：$Path"
  }
}

function Read-PackageVersion {
  param(
    [string]$PackageJsonPath,
    [string]$Label
  )

  Assert-ExistingPath -Path $PackageJsonPath -Kind Leaf -Message "缺少 $Label 的 package.json"
  $package = Get-Content -LiteralPath $PackageJsonPath -Raw | ConvertFrom-Json
  if ($null -eq $package.version -or [string]::IsNullOrWhiteSpace([string]$package.version)) {
    throw "无法读取 $Label 版本：$PackageJsonPath"
  }
  return [string]$package.version
}

# 定位 pnpm 的 Node js 入口：pnpm.cmd/.ps1 旁的 node_modules/pnpm/bin/pnpm.cjs。
# 只接受可由选定 Node 直接执行的 js；找不到就响亮失败，避免回退到 shim 自带 Node。
function Resolve-PnpmCli {
  param([string]$PnpmCommandPath)

  $commandDir = Split-Path -Parent $PnpmCommandPath
  $candidates = @(
    (Join-Path $commandDir 'node_modules/pnpm/bin/pnpm.cjs'),
    (Join-Path $commandDir 'pnpm.cjs')
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
  }
  return $null
}

function Copy-RepositoryTree {
  param(
    [string]$Source,
    [string]$Destination,
    [string]$RelativePath = ''
  )

  if (-not (Test-Path -LiteralPath $Destination -PathType Container)) {
    New-Item -ItemType Directory -Path $Destination -ErrorAction Stop | Out-Null
  }

  foreach ($item in Get-ChildItem -LiteralPath $Source -Force) {
    $relative = if ($RelativePath -eq '') { $item.Name } else { "$RelativePath/$($item.Name)" }

    if ($ExcludedTopLevel -contains $relative) { continue }
    if ($ExcludedDirectoryNames -contains $item.Name) { continue }
    # 永不跟随 junction/symlink：副本只包含实体文件与目录。
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }

    if ($item.PSIsContainer) {
      if ($relative -match '^packages/[^/]+/lib$') { continue }
      Copy-RepositoryTree -Source $item.FullName -Destination (Join-Path $Destination $item.Name) -RelativePath $relative
    } else {
      if ($item.Name -like '*.tsbuildinfo') { continue }
      Copy-Item -LiteralPath $item.FullName -Destination (Join-Path $Destination $item.Name) -Force -ErrorAction Stop
    }
  }
}

# 把宿主精确版本写入副本根 package.json 的 pnpm.overrides；只改副本。
function Set-CopyPnpmOverrides {
  param(
    [string]$CopyRoot,
    [System.Collections.Specialized.OrderedDictionary]$Overrides
  )

  $copyPackageJson = Join-Path $CopyRoot 'package.json'
  Assert-ExistingPath -Path $copyPackageJson -Kind Leaf -Message '副本缺少根 package.json'

  $copyPackage = Get-Content -LiteralPath $copyPackageJson -Raw | ConvertFrom-Json
  $overrideObject = New-Object PSObject
  foreach ($name in $Overrides.Keys) {
    $overrideObject | Add-Member -MemberType NoteProperty -Name $name -Value $Overrides[$name]
  }

  if ($null -eq $copyPackage.pnpm) {
    $copyPackage | Add-Member -MemberType NoteProperty -Name 'pnpm' -Value (New-Object PSObject)
  }
  $copyPackage.pnpm | Add-Member -MemberType NoteProperty -Name 'overrides' -Value $overrideObject -Force

  $json = $copyPackage | ConvertTo-Json -Depth 10
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText($copyPackageJson, $json + [Environment]::NewLine, $utf8)
}

# 清理前摘除所有链接（不跟随）。Get-ChildItem 非递归列出子项，遇到 ReparsePoint
# 只删除链接本身（[IO.Directory]::Delete(path, false) 对 Junction/Symlink 不进入目标）。
function Remove-ReparsePoints {
  param([string]$Path)

  foreach ($item in Get-ChildItem -LiteralPath $Path -Force) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      if ($item.PSIsContainer) {
        [IO.Directory]::Delete($item.FullName, $false)
      } else {
        [IO.File]::Delete($item.FullName)
      }
    } elseif ($item.PSIsContainer) {
      Remove-ReparsePoints -Path $item.FullName
    }
  }
}

# 只允许删除系统临时目录下、本次 GUID 命名的副本；任何其他路径都拒绝。
function Remove-IsolatedCopy {
  param(
    [string]$Path,
    [string]$ExpectedLeaf
  )

  $full = [IO.Path]::GetFullPath($Path)
  $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([char[]]@('\', '/'))
  $leaf = Split-Path -Leaf $full
  $parent = [IO.Path]::GetFullPath((Split-Path -Parent $full)).TrimEnd([char[]]@('\', '/'))

  if ($leaf -ne $ExpectedLeaf -or $parent -ne $tempRoot) {
    throw "拒绝清理非本次 GUID 副本：$full"
  }
  if (-not (Test-Path -LiteralPath $full)) { return }

  Remove-ReparsePoints -Path $full
  Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop
}

function Invoke-Gate {
  param(
    [string]$Label,
    [string[]]$Arguments,
    [string]$Executable = $script:PnpmExe
  )

  Write-Host ''
  Write-Host "=== $Label ===" -ForegroundColor Cyan

  # Windows PowerShell 5.1：EAP=Stop 下原生命令写 stderr 可能误抛终止错误，
  # 故仅在这一段降到 Continue，并立即读取退出码后恢复。
  $previous = $ErrorActionPreference
  $code = 1
  try {
    $ErrorActionPreference = 'Continue'
    & $Executable @Arguments
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  if ($code -ne 0) {
    throw "$Label 失败（退出码 $code）"
  }
}

# 所有 pnpm 命令都由选定 Node 执行 js 入口，不再经过会硬编码 sibling node.exe 的 shim。
function Invoke-PnpmGate {
  param(
    [string]$Label,
    [string[]]$Arguments
  )

  Invoke-Gate -Label $Label -Executable $script:PnpmExe -Arguments (@($script:PnpmCli) + $Arguments)
}
function Assert-PnpmChildNode {
  param([string]$ExpectedVersion)

  Write-Host ''
  Write-Host '=== pnpm 子进程 Node 版本探测（process.version） ===' -ForegroundColor Cyan
  $previous = $ErrorActionPreference
  $output = @()
  $code = 1
  try {
    $ErrorActionPreference = 'Continue'
    $output = & $script:PnpmExe $script:PnpmCli exec node -p process.version 2>$null
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  $actual = ([string]($output -join '')).Trim()
  if ($code -ne 0) {
    throw "pnpm 子进程 Node 版本探测失败：退出码 $code"
  }
  if ($actual -ne $ExpectedVersion) {
    throw "pnpm 子进程未使用选定 Node：期望 $ExpectedVersion，实际 $actual（PATH 前置或 shim 回归）"
  }
  Write-Host "pnpm 子进程 Node 版本通过：$actual"
}


function Invoke-NodeImportGate {
  param(
    [string]$Label,
    [string]$TargetPath
  )

  Assert-ExistingPath -Path $TargetPath -Kind Leaf -Message "$Label 产物不存在"

  $previousTarget = $env:DSH_COMPAT_IMPORT_TARGET
  try {
    $env:DSH_COMPAT_IMPORT_TARGET = [IO.Path]::GetFullPath($TargetPath)
    Invoke-Gate -Label $Label -Executable $script:NodeExe -Arguments @('-e', $script:NodeImportScript)
  } finally {
    if ($null -eq $previousTarget) {
      Remove-Item Env:DSH_COMPAT_IMPORT_TARGET -ErrorAction SilentlyContinue
    } else {
      $env:DSH_COMPAT_IMPORT_TARGET = $previousTarget
    }
  }
}

# 浏览器产物必须请求 primitives 包根；出现 /client 子路径 require 即失败。
function Assert-PrimitivesRootRequire {
  param(
    [string]$Label,
    [string]$ClientPath
  )

  Assert-ExistingPath -Path $ClientPath -Kind Leaf -Message "$Label 产物不存在"
  $content = Get-Content -LiteralPath $ClientPath -Raw
  $rootRequire = 'require("@deepseek-ai/dsh-client-ui-primitives")'
  $subpathPattern = 'require\(\s*["'']@deepseek-ai/dsh-client-ui-primitives/client["'']\s*\)'

  if (-not $content.Contains($rootRequire)) {
    throw "$Label 未包含 primitives 包根 require：$rootRequire"
  }
  if ($content -match $subpathPattern) {
    throw "$Label 含禁用 primitives/client 子路径 require"
  }
  Write-Host "$Label 通过（primitives 包根 require，未命中 /client 子路径）。"
}

$exitCode = 0
try {
  Assert-ExistingPath -Path $HarnessRoot -Kind Container -Message 'HarnessRoot 不存在或不是目录'
  $Harness = (Resolve-Path -LiteralPath $HarnessRoot).Path
  $HarnessPackageJson = Join-Path $Harness 'package.json'
  Assert-ExistingPath -Path $HarnessPackageJson -Kind Leaf -Message 'HarnessRoot 缺少 package.json'

  $HarnessPackage = Get-Content -LiteralPath $HarnessPackageJson -Raw | ConvertFrom-Json
  if ($null -eq $HarnessPackage.version -or [string]::IsNullOrWhiteSpace([string]$HarnessPackage.version)) {
    throw "无法从宿主 package.json 读取 version：$HarnessPackageJson"
  }
  if ($null -eq $HarnessPackage.engines -or [string]::IsNullOrWhiteSpace([string]$HarnessPackage.engines.node)) {
    throw "宿主 package.json 缺少 engines.node，无法判定 Node 兼容性：$HarnessPackageJson"
  }
  $NodeRange = [string]$HarnessPackage.engines.node

  Write-Host "宿主根：$Harness"
  Write-Host "宿主版本：$($HarnessPackage.version)"
  Write-Host "宿主 engines.node：$NodeRange"

  $semverIndex = Join-Path $Harness 'node_modules/semver/index.js'
  Assert-ExistingPath -Path (Join-Path $Harness 'node_modules') -Kind Container -Message '宿主未安装依赖（缺少 node_modules）'
  Assert-ExistingPath -Path $semverIndex -Kind Leaf -Message '宿主缺少 node_modules/semver/index.js，无法判定 Node 兼容性'

  $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $nodeCommand) {
    throw "未找到 Node.js（node）。本门禁要求 Node 满足宿主 engines.node：$NodeRange"
  }
  $NodeExe = $nodeCommand.Source
  $nodeVersionText = & $NodeExe --version
  $nodeExitCode = $LASTEXITCODE
  if ($nodeExitCode -ne 0) {
    throw "node --version 失败（退出码 $nodeExitCode）"
  }
  $nodeVersionText = ([string]($nodeVersionText -join '')).Trim()
  if ($nodeVersionText -notmatch '^v?(\d+\.\d+\.\d+)') {
    throw "无法解析 Node 版本：$nodeVersionText"
  }
  $expectedNodeVersion = "v$($Matches[1])"

  $previousRange = $env:DSH_COMPAT_NODE_RANGE
  $previousSemverUrl = $env:DSH_COMPAT_SEMVER_URL
  $previousPreference = $ErrorActionPreference
  $satisfiesExit = 1
  $satisfiesOutput = @()
  try {
    $env:DSH_COMPAT_NODE_RANGE = $NodeRange
    $env:DSH_COMPAT_SEMVER_URL = ([Uri]::new([IO.Path]::GetFullPath($semverIndex))).AbsoluteUri
    $ErrorActionPreference = 'Continue'
    $satisfiesOutput = & $NodeExe -e $NodeEnginesScript 2>&1
    $satisfiesExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousPreference
    if ($null -eq $previousRange) {
      Remove-Item Env:DSH_COMPAT_NODE_RANGE -ErrorAction SilentlyContinue
    } else {
      $env:DSH_COMPAT_NODE_RANGE = $previousRange
    }
    if ($null -eq $previousSemverUrl) {
      Remove-Item Env:DSH_COMPAT_SEMVER_URL -ErrorAction SilentlyContinue
    } else {
      $env:DSH_COMPAT_SEMVER_URL = $previousSemverUrl
    }
  }
  if ($satisfiesExit -ne 0) {
    $detail = ([string]($satisfiesOutput -join "`n")).Trim()
    throw "无法用宿主 semver 判定 Node engines（退出码 $satisfiesExit）：$detail"
  }
  $satisfiesText = ([string]($satisfiesOutput -join '')).Trim()
  if ($satisfiesText -ne 'SATISFIED') {
    throw "Node $nodeVersionText 不满足宿主 engines.node（$NodeRange）。请切换到满足该范围的 Node（见上方输出的宿主 engines.node）后重跑；不得降级、改宿主 engines 或用其他 Node/宿主绕过。"
  }
  Write-Host "Node 版本：$nodeVersionText（满足宿主 engines.node）"

  $ReactPackagePaths = [ordered]@{
    'react' = Join-Path $Harness 'packages/client/ui-primitives/node_modules/react/package.json'
    'react-dom' = Join-Path $Harness 'packages/client/ui-primitives/node_modules/react-dom/package.json'
    '@types/react' = Join-Path $Harness 'node_modules/@types/react/package.json'
    '@types/react-dom' = Join-Path $Harness 'node_modules/@types/react-dom/package.json'
  }
  $ReactOverrides = [ordered]@{}
  foreach ($name in $ReactPackagePaths.Keys) {
    $ReactOverrides[$name] = Read-PackageVersion -PackageJsonPath $ReactPackagePaths[$name] -Label "$name（宿主）"
  }
  $primitivesClientIndex = Join-Path $Harness 'packages/client/ui-primitives/src/client/index.ts'
  $primitivesClientIndexState = if (Test-Path -LiteralPath $primitivesClientIndex -PathType Leaf) { '存在（可用源码 alias）' } else { '不存在（不可用源码 alias）' }
  Write-Host "React 精确版本：react=$($ReactOverrides['react'])；react-dom=$($ReactOverrides['react-dom'])；@types/react=$($ReactOverrides['@types/react'])；@types/react-dom=$($ReactOverrides['@types/react-dom'])"
  Write-Host "primitives src/client/index.ts：$primitivesClientIndexState"

  # 优先原生 pnpm.cmd/.exe：Windows PowerShell 5.1 下 ExternalScript（pnpm.ps1）
  # 不保证回传 $LASTEXITCODE，会把失败误判为成功。
  $pnpmCommand = Get-Command pnpm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $pnpmCommand) {
    $pnpmCommand = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  }
  if ($null -eq $pnpmCommand) {
    throw '未找到 pnpm 可执行文件（pnpm.cmd/.exe）。'
  }
  $pnpmCli = Resolve-PnpmCli -PnpmCommandPath $pnpmCommand.Source
  if ($null -eq $pnpmCli) {
    throw "无法定位 pnpm CLI js（node_modules/pnpm/bin/pnpm.cjs）：$($pnpmCommand.Source)。不能用自带 Node 的 shim，以免绕过 engines 校验。"
  }
  $PnpmCli = $pnpmCli
  $PnpmExe = $NodeExe
  Write-Host "pnpm CLI：$PnpmCli（由 $NodeExe 执行）"

  $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  $WorkId = [guid]::NewGuid().ToString('N')
  $WorkDir = Join-Path $tempRoot ('dsh-compat-' + $WorkId)
  if (Test-Path -LiteralPath $WorkDir) {
    throw "临时副本目录已存在：$WorkDir"
  }
  New-Item -ItemType Directory -Path $WorkDir -ErrorAction Stop | Out-Null
  Write-Host "隔离副本：$WorkDir"

  Write-Host '复制当前工作区（排除 .git/、node_modules/、deepseek-harness/、.superpowers/、packages/*/lib 与构建缓存）...'
  Copy-RepositoryTree -Source $SourceRoot -Destination $WorkDir

  Write-Host '把宿主 React 精确版本写入副本 pnpm.overrides（只影响本次临时副本）...'
  Set-CopyPnpmOverrides -CopyRoot $WorkDir -Overrides $ReactOverrides

  $CopyHarness = Join-Path $WorkDir 'deepseek-harness'
  if (Test-Path -LiteralPath $CopyHarness) {
    throw "副本内 deepseek-harness 未被排除：$CopyHarness"
  }
  # PS 5.1：Junction 的目标用 -Value 传入（-Target 是 Value 的别名）。
  New-Item -ItemType Junction -Path $CopyHarness -Value $Harness -ErrorAction Stop | Out-Null

  $junction = Get-Item -LiteralPath $CopyHarness -Force
  if (-not ($junction.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "未能建立指向 HarnessRoot 的 Junction：$CopyHarness"
  }

  Assert-ExistingPath -Path (Join-Path $CopyHarness 'packages/core/agent/package.json') -Kind Leaf -Message '宿主缺少 packages/core/agent/package.json'
  Assert-ExistingPath -Path (Join-Path $CopyHarness 'packages/core/agent/lib/index.js') -Kind Leaf -Message '宿主未构建（缺少 packages/core/agent/lib/index.js）'
  Write-Host '宿主已构建检查通过。'

  # 把选定 Node 目录前置 PATH，让 pnpm 子进程（vitest 等 shim）也解析到同一 Node。
  $PathBeforeGate = $env:PATH
  $env:PATH = (Split-Path -Parent $NodeExe) + [IO.Path]::PathSeparator + $PathBeforeGate
  Write-Host "pnpm 子进程 PATH 前置：$(Split-Path -Parent $NodeExe)"

  Push-Location -LiteralPath $WorkDir
  try {
    Assert-PnpmChildNode -ExpectedVersion $expectedNodeVersion
    Invoke-PnpmGate -Label 'pnpm install（允许更新副本 lockfile）' -Arguments @('install', '--no-frozen-lockfile')
    Invoke-PnpmGate -Label 'usage bundle' -Arguments @('--dir', 'packages/usage', 'run', 'bundle')
    Invoke-PnpmGate -Label 'usage test' -Arguments @('--dir', 'packages/usage', 'run', 'test')
    Invoke-PnpmGate -Label 'usage typecheck' -Arguments @('--dir', 'packages/usage', 'run', 'typecheck')
    Invoke-PnpmGate -Label 'toolkit test' -Arguments @('--dir', 'packages/toolkit', 'run', 'test')
    Invoke-PnpmGate -Label 'toolkit typecheck' -Arguments @('--dir', 'packages/toolkit', 'run', 'typecheck')
    Invoke-PnpmGate -Label 'toolkit bundle' -Arguments @('--dir', 'packages/toolkit', 'run', 'bundle')

    Invoke-NodeImportGate -Label 'usage Node 产物 import' -TargetPath (Join-Path $WorkDir 'packages/usage/lib/index.js')
    Invoke-NodeImportGate -Label 'toolkit Node 产物 import' -TargetPath (Join-Path $WorkDir 'packages/toolkit/lib/index.js')
    Assert-PrimitivesRootRequire -Label 'usage 浏览器产物' -ClientPath (Join-Path $WorkDir 'packages/usage/lib/client.js')
    Assert-PrimitivesRootRequire -Label 'toolkit 浏览器产物' -ClientPath (Join-Path $WorkDir 'packages/toolkit/lib/client.js')
  } finally {
    Pop-Location
  }

  Write-Host ''
  Write-Host "兼容门禁全部通过：宿主 $($HarnessPackage.version)（$Harness）" -ForegroundColor Green
} catch {
  Write-Host ''
  Write-Host "兼容门禁失败：$($_.Exception.Message)" -ForegroundColor Red
  $exitCode = 1
} finally {
  if ($null -ne $PathBeforeGate) {
    $env:PATH = $PathBeforeGate
  }
  if ($null -ne $WorkDir) {
    try {
      Remove-IsolatedCopy -Path $WorkDir -ExpectedLeaf ('dsh-compat-' + $WorkId)
      Write-Host "已清理隔离副本：$WorkDir"
    } catch {
      # 清理失败不能把已通过/已失败的门禁结果伪装成成功；保留非零退出码。
      $exitCode = 1
      $cleanupError = $_.Exception.Message
      $junctionPath = Join-Path $WorkDir 'deepseek-harness'
      $junctionState = '未发现残留 deepseek-harness Junction'

      # 失败路径仍先尝试摘除最危险的宿主 Junction；即使失败也给出安全的后续指令。
      try {
        if (Test-Path -LiteralPath $junctionPath) {
          $junction = Get-Item -LiteralPath $junctionPath -Force -ErrorAction Stop
          if ($junction.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            [IO.Directory]::Delete($junctionPath, $false)
            $junctionState = '已单独摘除 deepseek-harness Junction'
          } else {
            $junctionState = 'deepseek-harness 不是 ReparsePoint，未自动处理'
          }
        }
      } catch {
        $junctionState = "单独摘除 deepseek-harness Junction 失败：$($_.Exception.Message)"
      }

      Write-Warning "清理隔离副本失败：$WorkDir`n$cleanupError`n$junctionState。请先摘除副本内所有 junction/symlink（只删除链接本身，例如 [IO.Directory]::Delete(`$link, `$false)），至少确保 $junctionPath 与各 node_modules 下的链接已移除，再删除整个副本；不要在 PowerShell 5.1 中直接对含 Junction 的目录执行 Remove-Item -Recurse，否则可能跟随链接进入 HarnessRoot。"
    }
  }
}

exit $exitCode

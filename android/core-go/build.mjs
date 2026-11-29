#!/usr/bin/env node
/**
 * 编译 libclash.so（mihomo 内核的 Android JNI 库）。
 *
 * 产物直接放进 app/src/main/jniLibs/<abi>/libclash.so，由 Gradle 打进 APK。
 *
 * 用法：
 *   node android/core-go/build.mjs            # arm64-v8a + armeabi-v7a
 *   node android/core-go/build.mjs arm64-v8a  # 只编一个 ABI
 *
 * 前置：Go 1.22+、Android NDK、GOPROXY 可达（国内建议 https://goproxy.cn,direct）。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, copyFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const jniLibs = join(root, 'android/app/src/main/jniLibs')
const out = join(here, 'build')

const NDK = process.env.ANDROID_NDK_HOME
  || join(process.env.LOCALAPPDATA || '', 'Android/Sdk/ndk/27.1.12297006')
const isWin = process.platform === 'win32'
const toolchain = join(NDK, `toolchains/llvm/prebuilt/${isWin ? 'windows-x86_64' : 'linux-x86_64'}/bin`)
const api = 26

const ABIS = {
  'arm64-v8a': { goarch: 'arm64', cc: `aarch64-linux-android${api}-clang`, goarm: '' },
  'armeabi-v7a': { goarch: 'arm', cc: `armv7a-linux-androideabi${api}-clang`, goarm: '7' },
}

const target = process.argv[2]
const list = target ? [target] : Object.keys(ABIS)
if (target && !ABIS[target]) {
  console.error(`未知 ABI: ${target}（可选：${Object.keys(ABIS).join(', ')}）`)
  process.exit(1)
}
if (!existsSync(toolchain)) {
  console.error(`找不到 NDK toolchain: ${toolchain}\n请设置 ANDROID_NDK_HOME`)
  process.exit(1)
}

mkdirSync(out, { recursive: true })

for (const abi of list) {
  const { goarch, cc, goarm } = ABIS[abi]
  const ccPath = isWin ? join(toolchain, `${cc}.cmd`) : join(toolchain, cc)
  const so = join(out, abi, 'libclash.so')
  mkdirSync(dirname(so), { recursive: true })

  const env = {
    ...process.env,
    GOOS: 'android',
    GOARCH: goarch,
    GOARM: goarm,
    CGO_ENABLED: '1',
    CC: ccPath,
    CXX: isWin ? join(toolchain, `${cc}++.cmd`) : join(toolchain, `${cc}++`),
    GOFLAGS: '-mod=mod',
  }
  const ld = [
    '-s', '-w',
    '-X github.com/metacubex/mihomo/constant.Version=1.19.34',
    '-X github.com/metacubex/mihomo/constant.BuildTime=' + new Date().toISOString().slice(0, 10),
  ]

  console.log(`\n=== ${abi} (GOARCH=${goarch}) ===`)
  const start = Date.now()
  execFileSync('go', [
    'build',
    '-buildmode=c-shared',
    // cmfa：官方给"无 root 第三方嵌入"留的开关。没有它，sing_tun 在 GOOS=android
    // 下会无条件读 /data/system/packages.xml 生成按应用分流规则，普通 App 没这个权限，
    // 结果就是 TUN 栈整个起不来（build android rules: permission denied）。
    // 代价：失去按应用分流（include-package），Andriod 版本来也没做这块。
    '-tags', process.env.ANTUN_TAGS || 'with_gvisor no_tailscale no_zerotier no_easytier cmfa',
    '-trimpath',
    '-ldflags', ld.join(' '),
    '-o', so,
    '.',
  ], { cwd: here, env, stdio: 'inherit', shell: false })

  const dst = join(jniLibs, abi, 'libclash.so')
  mkdirSync(dirname(dst), { recursive: true })
  copyFileSync(so, dst)
  const mb = (statSync(dst).size / 1048576).toFixed(2)
  console.log(`→ ${abi}: libclash.so ${mb} MiB（${((Date.now() - start) / 1000).toFixed(0)}s）`)
}

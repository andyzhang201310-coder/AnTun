#!/usr/bin/env node
/**
 * 一条命令出 APK：npm run android:apk [debug|release] [-- --no-assets]
 *
 * 步骤：前端构建 → 产物灌进 assets → gradlew 打包 → 打印每个 ABI 的体积。
 *
 * 灌 assets 直接 import 调用，不另起子进程：多一层进程在受限环境里更容易
 * 被 IO 钩子打断，而且错误信息会被吞掉。
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareAssets } from './prepare-assets.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const android = join(root, 'android')
const isWin = process.platform === 'win32'

const args = process.argv.slice(2)
const variant = args.includes('release') ? 'release' : 'debug'
const skipAssets = args.includes('--no-assets')
const javaHome = process.env.JAVA_HOME_FOR_ANDROID || 'C:/Program Files/Microsoft/jdk-17.0.21.102-hotspot'

function run(cmd, cmdArgs, cwd, env) {
  console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}`)
  execFileSync(cmd, cmdArgs, { cwd, stdio: 'inherit', env: { ...process.env, ...env }, shell: isWin })
}

if (!skipAssets) {
  run('npm', ['run', 'build'], root)
  await prepareAssets()
}

if (!existsSync(javaHome)) {
  console.warn(`警告：未找到 JDK 17（${javaHome}），若构建失败请设置 JAVA_HOME_FOR_ANDROID`)
}

// 版本号以 Gradle 为准：versionName / versionCode 只在 build.gradle.kts 里定义，
// 归档文件名必须带上它，否则一堆 app-arm64-v8a-release.apk 根本分不清是哪个版本。
const gradlePath = join(android, 'app/build.gradle.kts')
const gradleSrc = readFileSync(gradlePath, 'utf8')
const versionName = /versionName\s*=\s*"([^"]+)"/.exec(gradleSrc)?.[1]
if (!versionName) throw new Error(`未能从 ${gradlePath} 解析 versionName`)

// 先删掉上一次的中间产物 APK 再打包。
// 原因：libclash.so 有 48 MiB，AGP 的增量打包会往既有 APK 文件上续写，
// 旧数据不会被回收 —— 改一次内核，debug 包就从 19 MiB 涨到 37 MiB，
// 而 zip 里只登记了一份 .so（压缩后 19.3 MB），多出来的约 19 MB 是死数据。
// 注意：这里只清 Gradle 的 outputs 目录，已归档的成品在 dist-apk/ 下，不会被删。
const outDir = join(android, 'app/build/outputs/apk', variant)
if (existsSync(outDir)) {
  for (const f of readdirSync(outDir).filter((n) => n.endsWith('.apk'))) {
    try {
      unlinkSync(join(outDir, f))
    } catch (e) {
      console.warn(`清理旧 APK 失败（可能被占用）：${f} ${e.message}`)
    }
  }
}

run(isWin ? 'gradlew.bat' : './gradlew', [`assemble${variant[0].toUpperCase()}${variant.slice(1)}`], android, {
  JAVA_HOME: javaHome,
})

// 成品归档：dist-apk/AnTun_<版本>_<ABI>.apk
// 只增不删 —— 同一版本重打包会覆盖同名文件（这是修正），其它版本一律保留。
const archiveDir = join(root, 'dist-apk')
mkdirSync(archiveDir, { recursive: true })

if (existsSync(outDir)) {
  console.log(`\n产物（${variant}，versionName ${versionName}）：`)
  // AGP 8 移除了 VariantOutput.outputFileName，没法在 Gradle 层改产物名，
  // 所以这里打包完就把 app-<abi>-<variant>.apk 改名成 AnTun_<版本>_<abi>.apk，
  // 让 outputs 目录里直接是可辨识的版本名，而不是一堆同名的 app-*.apk。
  const renamed = new Map()
  for (const f of readdirSync(outDir).filter((n) => n.endsWith('.apk'))) {
    const src = join(outDir, f)
    const mb = statSync(src).size / 1048576
    // 兼容已被改名过的产物，重复执行脚本不会把名字叠成 AnTun_1.9.1_AnTun_...
    const abi =
      /^AnTun_.+?_(arm64-v8a|armeabi-v7a|universal)(?:_debug)?\.apk$/.exec(f)?.[1] ??
      /^app-(.+?)-[a-z]+\.apk$/.exec(f)?.[1] ??
      'universal'
    const suffix = variant === 'release' ? '' : `_${variant}`
    const name = `AnTun_${versionName}_${abi}${suffix}.apk`
    const target = join(archiveDir, name)

    // 1) 先归档（历史版本只增不删）
    if (resolve(src) !== resolve(target)) copyFileSync(src, target)

    // 2) 再把 Gradle 产物改名，outputs 目录里直接带版本号
    if (f !== name) {
      const next = join(outDir, name)
      try {
        unlinkSync(next) // Windows 上 rename 到已存在的文件会失败，先清掉同名残留
      } catch {
        /* 不存在就忽略 */
      }
      renameSync(src, next)
      renamed.set(f, name)
    }
    console.log(`  ${name}  ${mb.toFixed(2)} MiB`)
  }

  // 3) output-metadata.json 里的 outputFile 同步改名，避免元数据指向不存在的文件
  const metaPath = join(outDir, 'output-metadata.json')
  if (renamed.size && existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
      let touched = false
      for (const el of meta.elements ?? []) {
        if (el.outputFile && renamed.has(el.outputFile)) {
          el.outputFile = renamed.get(el.outputFile)
          touched = true
        }
      }
      if (touched) writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8')
    } catch (e) {
      console.warn(`output-metadata.json 同步失败（不影响 APK）：${e.message}`)
    }
  }

  const kept = readdirSync(archiveDir).filter((n) => n.endsWith('.apk')).sort()
  console.log(`\ndist-apk/ 现有 ${kept.length} 个历史包（不删除）：`)
  for (const f of kept) console.log(`  ${f}`)
}

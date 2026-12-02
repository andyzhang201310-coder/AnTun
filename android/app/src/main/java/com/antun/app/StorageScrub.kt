package com.antun.app

import android.app.Activity
import android.content.Context
import android.os.Process
import android.util.Log
import org.json.JSONObject
import java.io.File

/**
 * 本地存储明文残留清理（1.9.26）。
 *
 * 1.9.17 起 localStorage 是 AES-GCM 密文，但 LevelDB 只追加：老明文值被逻辑删除后，
 * 物理块仍留在 `app_webview/Local Storage/leveldb` 下的 `.ldb` 文件 里。要真正抹掉只能把整个
 * 数据库目录删掉重建。
 *
 * 文件句柄决定了不能在 WebView 运行期间删（Linux 上 unlink 后写入会落到不可见的
 * inode，重启即丢）。所以拆两步：
 *   ① 前端 `scrubBegin` 把全量存档写成加密备份 + 标记 `wipe`，然后重启进程；
 *   ② 新进程 `MainActivity.onCreate`（WebView 创建之前）执行 [applyPendingWipe]
 *      删目录，标记切 `restore`；前端启动时 `scrubRestore` 取回备份写回。
 *
 * 备份文件走 [SecretStore]（AndroidKeyStore），所以"清理过程中多出来的那份拷贝"
 * 本身也是密文。
 */
object StorageScrub {
    private const val TAG = "AnTunScrub"
    private const val STAGE_FILE = "storage-scrub.json"
    private const val BACKUP_FILE = "storage-scrub.bak"
    private const val DONE_FILE = "storage-scrub.done"

    private data class Stage(
        val stage: String = "none",
        val scanSize: Long = 0,
        val scanMtime: Long = 0,
        val scanHits: Int = 0,
        val scanned: Boolean = false,
    )

    private data class Scan(val size: Long, val mtime: Long, val hits: Int)

    /** 明文特征：zustand 存档键名 + 各类分享链接前缀（LevelDB 的 snappy 不抹字面量） */
    private val PATTERNS = listOf(
        "subscriptionUrl", "vless://", "vmess://", "trojan://", "hysteria2://",
    ).map { it.toByteArray(Charsets.ISO_8859_1) }

    private fun dir(ctx: Context) = File(ctx.filesDir, "antun")
    private fun stageFile(ctx: Context) = File(dir(ctx), STAGE_FILE)
    private fun backupFile(ctx: Context) = File(dir(ctx), BACKUP_FILE)

    /** WebView 用户数据目录：`/data/data/<pkg>/app_webview` */
    private fun webDir(ctx: Context) = File(ctx.applicationInfo.dataDir, "app_webview")

    private fun readStage(ctx: Context): Stage {
        val f = stageFile(ctx)
        if (!f.exists()) return Stage()
        return runCatching {
            val o = JSONObject(f.readText())
            Stage(
                stage = o.optString("stage", "none").ifEmpty { "none" },
                scanSize = o.optLong("scanSize", 0),
                scanMtime = o.optLong("scanMtime", 0),
                scanHits = o.optInt("scanHits", 0),
                scanned = o.optBoolean("scanned", false),
            )
        }.getOrDefault(Stage())
    }

    private fun writeStage(ctx: Context, st: Stage) {
        runCatching {
            dir(ctx).mkdirs()
            stageFile(ctx).writeText(
                JSONObject()
                    .put("stage", st.stage)
                    .put("scanSize", st.scanSize)
                    .put("scanMtime", st.scanMtime)
                    .put("scanHits", st.scanHits)
                    .put("scanned", st.scanned)
                    .toString(),
            )
        }
    }

    // ───────────────────────── 扫描 ─────────────────────────

    /**
     * localStorage 的物理目录。Android 10 之前是 `app_webview/Local Storage`，
     * 新版本（实测 Android 15）多一层 `Default/`，两种布局都要覆盖 —— 只认旧路径
     * 会让扫描一直返回 0，安静地漏掉所有残留。
     */
    private fun lsDirs(ctx: Context): List<File> {
        val root = webDir(ctx)
        return listOf(File(root, "Local Storage"), File(root, "Default/Local Storage"))
            .filter { it.isDirectory }
    }

    /** 只扫 `Local Storage`：localStorage 的全部物理块都在这里，Cache 之类不含存档 */
    private fun scanPlain(ctx: Context): Scan {
        val roots = lsDirs(ctx)
        if (roots.isEmpty()) return Scan(0, 0, 0)
        var total = 0L
        var newest = 0L
        var hits = 0
        var seen = 0
        for (root in roots) {
            for (f in root.walkTopDown().filter { it.isFile }) {
                if (seen++ > 400 || total > 96L * 1024 * 1024) break
                val len = runCatching { f.length() }.getOrDefault(0L)
                total += len
                newest = maxOf(newest, runCatching { f.lastModified() }.getOrDefault(0L))
                // 单个 sst 正常只有几 MB，超大的多半是日志，跳过省时间
                if (len in 1..(16L * 1024 * 1024) && fileHasPlain(f)) hits++
            }
            if (total > 96L * 1024 * 1024) break
        }
        return Scan(total, newest, hits)
    }

    private fun fileHasPlain(f: File): Boolean = try {
        f.inputStream().use { ins ->
            val buf = ByteArray(64 * 1024)
            var carry = ByteArray(0)
            while (true) {
                val n = ins.read(buf)
                if (n <= 0) break
                val chunk = ByteArray(carry.size + n)
                System.arraycopy(carry, 0, chunk, 0, carry.size)
                System.arraycopy(buf, 0, chunk, carry.size, n)
                for (p in PATTERNS) if (indexOf(chunk, p) >= 0) return true
                // 留 64 字节重叠，避免特征词正好被切在块边界
                carry = if (chunk.size > 64) chunk.copyOfRange(chunk.size - 64, chunk.size) else chunk
            }
            false
        }
    } catch (_: Throwable) {
        false
    }

    private fun indexOf(hay: ByteArray, needle: ByteArray): Int {
        if (needle.isEmpty() || hay.size < needle.size) return -1
        outer@ for (i in 0..hay.size - needle.size) {
            for (j in needle.indices) if (hay[i + j] != needle[j]) continue@outer
            return i
        }
        return -1
    }

    // ───────────────────────── 对外能力 ─────────────────────────

    /** 供 `scrubStatus` 使用：阶段 + 明文命中数 + 是否有备份 */
    fun status(ctx: Context): JSONObject {
        val st = readStage(ctx)
        var hits = 0
        if (st.stage == "none") {
            val scan = scanPlain(ctx)
            hits = if (st.scanned && scan.size == st.scanSize && scan.mtime == st.scanMtime) {
                st.scanHits
            } else {
                writeStage(
                    ctx,
                    Stage(
                        stage = "none",
                        scanSize = scan.size,
                        scanMtime = scan.mtime,
                        scanHits = scan.hits,
                        scanned = true,
                    ),
                )
                scan.hits
            }
        }
        return JSONObject()
            .put("stage", st.stage)
            .put("plainHits", hits)
            .put("hasBackup", backupFile(ctx).exists())
    }

    /** 备份 + 标记。读回校验不过就放弃，绝不出现「备份坏了但库已删」 */
    fun begin(ctx: Context, payload: String): Boolean {
        if (payload.trim().length < 2) return false
        val bak = backupFile(ctx)
        if (!SecretStore.write(bak, payload)) return false
        val back = SecretStore.read(bak)
        if (back == null || back != payload) {
            bak.delete()
            Log.w(TAG, "backup verify failed, abort")
            return false
        }
        writeStage(ctx, Stage(stage = "wipe"))
        Log.i(TAG, "backup ready, ${payload.length} bytes, restart pending")
        return true
    }

    /** 返回备份内容并把状态归零；没有待恢复备份时返回 null */
    fun restore(ctx: Context): JSONObject? {
        if (readStage(ctx).stage != "restore") return null
        val bak = backupFile(ctx)
        val text = SecretStore.read(bak)
        if (text == null) {
            writeStage(ctx, Stage())
            return null
        }
        // 留一份 done 供人工兜底（同样是密文，几十 KB）
        runCatching { bak.renameTo(File(dir(ctx), DONE_FILE)) }
        writeStage(ctx, Stage())
        return runCatching { JSONObject(text) }.getOrNull()
    }

    /**
     * 启动早期执行：上次备份完没来得及删库（用户强杀）时补上。
     * 必须在 WebView 创建之前调用，见 MainActivity.onCreate。
     */
    fun applyPendingWipe(ctx: Context) {
        if (readStage(ctx).stage != "wipe") return
        val web = webDir(ctx)
        val ok = runCatching { web.deleteRecursively() }.getOrDefault(false)
        Log.i(TAG, "pending wipe ok=$ok path=${web.absolutePath}")
        // 删成功与否都切 restore：备份里的数据有效，必须还给用户
        writeStage(ctx, Stage(stage = "restore"))
    }

    /**
     * 结束当前进程，交给用户重新打开。
     *
     * 为什么不做「自动拉起」：Android 10+ 的后台启动限制会把普通闹钟的 PendingIntent
     * 丢掉，`setAlarmClock` 在 Android 15 上实测同样拉不起来（BAL 直接拒绝，logcat
     * 里没有任何异常，只是 Activity 没起来）。给应用加「悬浮窗」或「闹钟」权限去换
     * 一次自动重启不划算，改为明确告知用户重开 —— 反正也只有清理这一次。
     *
     * 必须 kill 进程：VpnService 是前台服务，只 `finishAffinity()` 的话进程会留在
     * 后台，下次点图标复用同一进程，WebView 的 leveldb 句柄没释放，删目录等于没删。
     */
    fun restart(activity: Activity) {
        Log.i(TAG, "quit for wipe, user should relaunch")
        activity.runOnUiThread {
            activity.finishAffinity()
            Process.killProcess(Process.myPid())
        }
    }
}

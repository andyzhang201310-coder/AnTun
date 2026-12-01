package com.antun.app

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 本地敏感文件加密（AndroidKeyStore）。
 *
 * 为什么需要：`credential.json` 里是 WireGuard 私钥，之前是明文 JSON 躺在
 * `filesDir/antun/` 下。root 设备、adb 备份、误传的崩溃日志都能把它带走，
 * 而拿到私钥就等于拿到了用户的 WARP 身份。
 *
 * 做法：在 AndroidKeyStore 里生成一把 AES-256 密钥（不可导出，与 App 的 uid +
 * 签名绑定），用 AES/GCM/NoPadding 加密，IV 与密文拼接后 Base64 落盘，前缀
 * `ANTUN-ENC1:` 标示格式。格式与桌面端 `vault.rs` 保持同名，只是密钥来源不同
 * （桌面用 DPAPI）。
 *
 * 兼容：读到不带前缀的老明文会原样返回并顺手加密写回，用户升级后无感。
 *
 * 注意：密钥随「清除应用数据 / 卸载」一起消失，此时解密失败 → 返回 null →
 * 上层按「没有凭证」重新注册一把新的，不会卡死在坏文件上。
 */
object SecretStore {
    private const val TAG = "AnTunSecret"
    private const val KEY_ALIAS = "antun_vault_v1"
    private const val KEYSTORE = "AndroidKeyStore"
    private const val TRANSFORM = "AES/GCM/NoPadding"
    private const val IV_LEN = 12
    private const val TAG_BITS = 128
    const val MAGIC = "ANTUN-ENC1:"

    private fun loadKeyStore(): KeyStore =
        KeyStore.getInstance(KEYSTORE).apply { load(null) }

    private fun secretKey(): SecretKey {
        val ks = loadKeyStore()
        (ks.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        gen.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    /** 明文 → `ANTUN-ENC1:<base64(iv||ciphertext||tag)>` */
    fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        val body = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val iv = cipher.iv
        val packed = ByteArray(iv.size + body.size)
        System.arraycopy(iv, 0, packed, 0, iv.size)
        System.arraycopy(body, 0, packed, iv.size, body.size)
        return MAGIC + Base64.encodeToString(packed, Base64.NO_WRAP)
    }

    /** 解密；格式不对或密钥失效返回 null */
    fun decrypt(sealed: String): String? {
        if (!sealed.startsWith(MAGIC)) return null
        return runCatching {
            val packed = Base64.decode(sealed.removePrefix(MAGIC).trim(), Base64.NO_WRAP)
            require(packed.size > IV_LEN)
            val iv = packed.copyOfRange(0, IV_LEN)
            val body = packed.copyOfRange(IV_LEN, packed.size)
            val cipher = Cipher.getInstance(TRANSFORM)
            cipher.init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(TAG_BITS, iv))
            String(cipher.doFinal(body), Charsets.UTF_8)
        }.onFailure { Log.w(TAG, "解密失败：${it.message}") }.getOrNull()
    }

    /** 加密写文件；失败返回 false（调用方决定是否降级） */
    fun write(file: File, plain: String): Boolean = runCatching {
        file.parentFile?.mkdirs()
        file.writeText(encrypt(plain))
        true
    }.onFailure { Log.w(TAG, "写入失败：${it.message}") }.getOrDefault(false)

    /** 读文件：密文解密；老明文读出来并迁移成密文 */
    fun read(file: File): String? {
        if (!file.exists()) return null
        val raw = runCatching { file.readText() }.getOrNull() ?: return null
        if (raw.startsWith(MAGIC)) return decrypt(raw)
        if (write(file, raw)) Log.i(TAG, "已把明文迁移为密文：${file.name}")
        return raw
    }
}

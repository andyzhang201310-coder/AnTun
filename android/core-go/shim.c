/*
 * JNI 中间层：把 Java 侧的调用转成对 Go 导出函数的调用，并提供
 * "从 Go 回调 Java" 的唯一通道（VpnService.protect）。
 *
 * 为什么 JNI 写在 C 而不是 Go：JNI 的 C 接口是一堆函数指针，Go 只能通过
 * cgo 间接调用；放在 C 里最直白，也避免在 Go 侧处理 JNIEnv 的线程附着问题。
 */
#include <jni.h>
#include <stddef.h>
#include "_cgo_export.h"

static JavaVM *g_vm = NULL;
static jobject g_protector = NULL;    /* VpnService 实例的全局引用 */
static jmethodID g_protect_method = NULL;

JNIEXPORT jint JNI_OnLoad(JavaVM *vm, void *reserved) {
    g_vm = vm;
    return JNI_VERSION_1_6;
}

/**
 * 供 Go 的 dialer socket hook 调用。
 * 可能在任意 Go 线程上被调，必须自己附着到 JVM。
 * 返回 1 表示 protect 成功（该 socket 已绑定到底层网络，不会绕回隧道）。
 */
int antun_protect(int fd) {
    JNIEnv *env = NULL;
    int attached = 0;
    jboolean ok = JNI_FALSE;

    if (g_vm == NULL || g_protector == NULL || g_protect_method == NULL) {
        return 0;
    }
    if ((*g_vm)->GetEnv(g_vm, (void **) &env, JNI_VERSION_1_6) != JNI_OK) {
        if ((*g_vm)->AttachCurrentThread(g_vm, (JNIEnv **) &env, NULL) != JNI_OK) {
            return 0;
        }
        attached = 1;
    }

    ok = (*env)->CallBooleanMethod(env, g_protector, g_protect_method, (jint) fd);
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        ok = JNI_FALSE;
    }

    if (attached) {
        (*g_vm)->DetachCurrentThread(g_vm);
    }
    return ok ? 1 : 0;
}

JNIEXPORT void JNICALL
Java_com_antun_app_NativeCore_setProtector(JNIEnv *env, jclass cls, jobject vpn) {
    (void) cls;
    if (g_protector != NULL) {
        (*env)->DeleteGlobalRef(env, g_protector);
        g_protector = NULL;
        g_protect_method = NULL;
    }
    if (vpn == NULL) {
        return;
    }
    g_protector = (*env)->NewGlobalRef(env, vpn);
    jclass c = (*env)->GetObjectClass(env, vpn);
    g_protect_method = (*env)->GetMethodID(env, c, "protect", "(I)Z");
    (*env)->DeleteLocalRef(env, c);
}

JNIEXPORT jint JNICALL
Java_com_antun_app_NativeCore_init(JNIEnv *env, jclass cls, jstring home) {
    (void) cls;
    const char *h = (*env)->GetStringUTFChars(env, home, NULL);
    jint r = antunInit((char *) h);
    (*env)->ReleaseStringUTFChars(env, home, h);
    return r;
}

JNIEXPORT jstring JNICALL
Java_com_antun_app_NativeCore_registerWarp(JNIEnv *env, jclass cls, jstring path) {
    (void) cls;
    const char *p = (*env)->GetStringUTFChars(env, path, NULL);
    char *err = antunRegisterWarp((char *) p);
    (*env)->ReleaseStringUTFChars(env, path, p);
    jstring s = (*env)->NewStringUTF(env, err);
    antunFree(err);
    return s;
}

JNIEXPORT jint JNICALL
Java_com_antun_app_NativeCore_setLog(JNIEnv *env, jclass cls, jstring path) {
    (void) cls;
    if (path == NULL) {
        return -1;
    }
    const char *p = (*env)->GetStringUTFChars(env, path, NULL);
    jint r = antunSetLog((char *) p);
    (*env)->ReleaseStringUTFChars(env, path, p);
    return r;
}

JNIEXPORT jint JNICALL
Java_com_antun_app_NativeCore_start(JNIEnv *env, jclass cls, jstring configPath) {
    (void) cls;
    const char *p = (*env)->GetStringUTFChars(env, configPath, NULL);
    jint r = antunStart((char *) p);
    (*env)->ReleaseStringUTFChars(env, configPath, p);
    return r;
}

JNIEXPORT jint JNICALL
Java_com_antun_app_NativeCore_setTunFd(JNIEnv *env, jclass cls, jint fd) {
    (void) env;
    (void) cls;
    return antunSetTunFd((int) fd);
}

JNIEXPORT jint JNICALL
Java_com_antun_app_NativeCore_stop(JNIEnv *env, jclass cls) {
    (void) env;
    (void) cls;
    return antunStop();
}

JNIEXPORT jstring JNICALL
Java_com_antun_app_NativeCore_version(JNIEnv *env, jclass cls) {
    (void) cls;
    char *v = antunVersion();
    jstring s = (*env)->NewStringUTF(env, v);
    antunFree(v);
    return s;
}

JNIEXPORT jstring JNICALL
Java_com_antun_app_NativeCore_lastError(JNIEnv *env, jclass cls) {
    (void) cls;
    char *e = antunLastError();
    jstring s = (*env)->NewStringUTF(env, e);
    antunFree(e);
    return s;
}

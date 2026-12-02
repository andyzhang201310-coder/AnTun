import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.antun.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.antun.app"
        // Android 8.0：WebView 路线由系统 WebView 版本决定下限（color-mix 需 Chromium 111+）
        minSdk = 26
        targetSdk = 36
        versionCode = 10930
        versionName = "1.9.30"
    }

    // 侧载分发：分 ABI 出两个包，下载体积约为 universal 的一半
    splits {
        abi {
            isEnable = true
            reset()
            include("arm64-v8a", "armeabi-v7a")
            isUniversalApk = false
        }
    }

    // 侧载签名：把 keystore.properties 放在 android/ 下即可自动启用（该文件已 gitignore）。
    // 没有这个文件时 release 产出 unsigned APK，debug 包仍可直接安装测试。
    val keystorePropsFile = rootProject.file("keystore.properties")
    // 注意：android{} 里的 `java` 指向 JavaPluginExtension，写全限定名 java.util.Properties
    // 会被解析成插件属性，所以这里用顶部 import 的 Properties。
    val keystoreProps = Properties().apply {
        if (keystorePropsFile.exists()) keystorePropsFile.inputStream().use { load(it) }
    }
    signingConfigs {
        if (keystoreProps.isNotEmpty()) {
            create("release") {
                storeFile = file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (keystoreProps.isNotEmpty()) signingConfig = signingConfigs.getByName("release")
        }
        debug {
            applicationIdSuffix = ".debug"
            // debug 包与正式包可共存，便于对照测试
        }
    }

    buildFeatures {
        // 壳层需要 BuildConfig.VERSION_NAME（AGP 8 默认关闭）
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        // .so 压缩进 APK（extractNativeLibs=true）：libclash.so 20.6 MiB vs 解压态 61 MiB
        jniLibs {
            useLegacyPackaging = true
        }
        resources {
            excludes += setOf("META-INF/*.kotlin_module", "META-INF/*.version", "kotlin/**")
        }
    }

    // 前端产物 dist/ 由 scripts/prepare-android-assets.mjs 拷到此目录，不手工维护
    androidResources {
        noCompress += listOf("dat", "json")
    }

    lint {
        abortOnError = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    // WebViewAssetLoader：用 https://appassets.androidplatform.net 承载前端，
    // 而不是 file://（file:// 的 origin 是 null，localStorage 与 fetch 行为都不可靠）
    implementation("androidx.webkit:webkit:1.12.1")

    // 单元测试：CoreConfig 渲染出的 YAML 要能落盘并被 mihomo -t 校验
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}

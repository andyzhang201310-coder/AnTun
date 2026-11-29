# @JavascriptInterface 的方法在 release 混淆后必须保名，否则 JS 侧调不到
-keepclassmembers class com.antun.app.AnTunBridge {
    public *;
}
-keep class com.antun.app.NativeCore { *; }
# WebView 通过反射调用 JS 接口，整个类保留
-keep class com.antun.app.web.** { *; }

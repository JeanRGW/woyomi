# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

-keepattributes *Annotation*
-keep class app.rgw.woyomi.** { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
    native <methods>;
}

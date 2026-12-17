// Root build file. The Android module is built separately from the pnpm
// workspace (see README.md). Requires JDK 17 + Android SDK 34.
plugins {
    id("com.android.application") version "8.5.2" apply false
    id("org.jetbrains.kotlin.android") version "2.0.20" apply false
}

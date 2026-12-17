import java.util.Properties
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val signingFile = rootProject.file("signing.local.properties")
val signing = Properties().apply {
    if (signingFile.isFile) signingFile.inputStream().use { load(it) }
}
android {
    namespace = "com.soundsync.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.soundsync.app"
        minSdk = 24
        targetSdk = 34
        versionCode = 3
        versionName = "2.0.3"
    }

    signingConfigs {
        if (signingFile.isFile) create("release") {
            storeFile = file(signing.getProperty("soundsync.storeFile", "soundsync-release.jks"))
            storePassword = signing.getProperty("soundsync.storePassword")
            keyAlias = signing.getProperty("soundsync.keyAlias")
            keyPassword = signing.getProperty("soundsync.keyPassword")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    sourceSets.getByName("main").assets.srcDir("../../windows/src/renderer")
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
    }
}

dependencies {
    implementation(files("libs/jsch-0.2.26.jar"))
    implementation(platform("androidx.compose:compose-bom:2024.09.03"))
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.6")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")

    // Networking: OkHttp (WebSocket client + TLS/WSS Internet tunnel) & Java-WebSocket (Android Host server)
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.java-websocket:Java-WebSocket:1.5.7")

    // QR Code generator & embedded camera scanner
    implementation("com.google.zxing:core:3.5.3")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
}

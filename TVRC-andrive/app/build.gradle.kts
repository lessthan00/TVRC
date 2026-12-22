plugins {
    id("com.android.application") version "8.5.2"
    id("org.jetbrains.kotlin.android") version "2.0.21"
}

android {
    namespace = "tvrc.app"
    compileSdk = 35
    buildToolsVersion = "35.0.0"

    defaultConfig {
        applicationId = "tvrc.app"
        minSdk = 26
        targetSdk = 35
        versionCode = 16
        versionName = "3.0.0-alpha.13"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // alpha 首版沿用 debug 签名，目标是「装得上」，上架前再换正式密钥
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    lint {
        abortOnError = false
    }

    testOptions {
        unitTests.isIncludeAndroidResources = true
    }

    sourceSets {
        named("main") {
            assets.srcDir(layout.buildDirectory.dir("generated/webAssets"))
        }
    }
}

// Single-source-of-truth sync: copy TVRC-web/public into generated assets/web/ at build time
val syncWebAssets = tasks.register<Copy>("syncWebAssets") {
    from(rootProject.file("../TVRC-web/public"))
    into(layout.buildDirectory.dir("generated/webAssets/web"))
}

tasks.named("preBuild") {
    dependsOn(syncWebAssets)
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation(project(":core"))
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.14.1")
}

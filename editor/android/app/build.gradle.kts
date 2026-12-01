plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// editor/package.json is the one version source. versionName is its "version"
// verbatim (X.Y.Z or X.Y.ZpN); versionCode packs it as MMmmppNN —
// ((major*100 + minor)*100 + patch)*100 + N — so 0.0.8 → 800 and 0.0.8p1 → 801.
// F-Droid's recipe and the release workflow both read the same file.
val editorVersion: String = run {
    val pkg = rootProject.file("../package.json").readText()
    Regex("\"version\"\\s*:\\s*\"([^\"]+)\"").find(pkg)?.groupValues?.get(1)
        ?: error("editor/package.json has no \"version\"")
}
val editorVersionCode: Int = run {
    val m = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)(?:p(\\d+))?$").matchEntire(editorVersion)
        ?: error("editor/package.json version \"$editorVersion\" is not X.Y.Z or X.Y.ZpN")
    val (major, minor, patch, n) = m.groupValues.drop(1).map { it.ifEmpty { "0" }.toInt() }
    require(minor < 100 && patch < 100 && n < 100) {
        "version $editorVersion overflows the MMmmppNN versionCode scheme"
    }
    ((major * 100 + minor) * 100 + patch) * 100 + n
}

// Release signing comes from the environment (CI secrets / a local keystore).
// Without INB4DOC_KEYSTORE the release APK is left unsigned — what F-Droid
// expects, since it signs with its own key.
val releaseKeystore: String? = System.getenv("INB4DOC_KEYSTORE")?.takeIf { it.isNotBlank() }

android {
    namespace = "inb4doc.editor"
    compileSdk = 35

    defaultConfig {
        applicationId = "inb4doc.editor"
        minSdk = 24
        targetSdk = 35
        versionCode = editorVersionCode
        versionName = editorVersion
    }

    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                storeFile = file(releaseKeystore)
                storePassword = System.getenv("INB4DOC_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("INB4DOC_KEY_ALIAS")
                keyPassword = System.getenv("INB4DOC_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        debug {
            isDebuggable = true
        }
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            if (releaseKeystore != null) signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }

    kotlinOptions {
        jvmTarget = "11"
    }

    sourceSets {
        getByName("main") {
            assets.srcDirs("src/main/assets")
        }
    }

    lint {
        abortOnError = false
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
}

// Google's mirror of Maven Central goes first: repo.maven.apache.org answers
// 429 Too Many Requests to shared CI IPs (GitHub runners) on a cold cache, and
// the plugin portal redirects to it too. mavenCentral() stays as the fallback.
// The URL is repeated because pluginManagement {} runs before the rest of this
// script and cannot see its vals.

pluginManagement {
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
    }
}

rootProject.name = "inb4doc"
include(":app")

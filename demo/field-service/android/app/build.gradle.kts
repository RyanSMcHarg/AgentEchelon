import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

// The deployment's settings come from local.properties (gitignored), never from source.
// A missing key builds as an empty string and the app shows "not configured".
val localProps = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}

fun localString(key: String, default: String = ""): String {
    val value = localProps.getProperty(key, default).trim()
    return "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
}

android {
    namespace = "dev.agentechelon.fieldtech"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.agentechelon.fieldtech"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"

        buildConfigField("String", "DISCOVERY_URL", localString("fieldtech.discoveryUrl"))
        buildConfigField("String", "CLIENT_ID", localString("fieldtech.clientId"))
        buildConfigField("String", "SCOPES", localString("fieldtech.scopes", "openid email profile"))
        buildConfigField("String", "PERSON_API_URL", localString("fieldtech.personApiUrl"))
        buildConfigField("String", "REGION", localString("fieldtech.region"))
        buildConfigField("String", "TRACKER_NAME", localString("fieldtech.trackerName"))

        // The sign-in redirect is a custom scheme equal to the applicationId, so it is unique to
        // this app. The same URI is registered as a callback URL on the issuer's app client.
        val redirectScheme = applicationId!!
        val redirectHost = "oauth2"
        buildConfigField("String", "REDIRECT_URI", "\"$redirectScheme://$redirectHost/callback\"")
        manifestPlaceholders["authRedirectScheme"] = redirectScheme
        manifestPlaceholders["authRedirectHost"] = redirectHost
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.service)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.browser)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.ui)
    implementation(libs.androidx.ui.graphics)
    implementation(libs.androidx.material3)

    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.okhttp)

    testImplementation(libs.junit)
}

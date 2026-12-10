package dev.agentechelon.fieldtech.auth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.IOException
import java.util.Base64

class OidcDiscoveryTest {
    @Test
    fun `reads the authorization and token endpoints`() {
        val doc = """
            {"issuer":"https://issuer.example.com","authorization_endpoint":"https://login.example.com/oauth2/authorize",
             "token_endpoint":"https://login.example.com/oauth2/token","jwks_uri":"https://issuer.example.com/jwks",
             "response_types_supported":["code"]}
        """.trimIndent()
        assertEquals(
            OidcEndpoints("https://login.example.com/oauth2/authorize", "https://login.example.com/oauth2/token"),
            OidcDiscovery.parse(doc),
        )
    }

    @Test(expected = IOException::class)
    fun `a document without a token endpoint is refused`() {
        OidcDiscovery.parse("""{"authorization_endpoint":"https://login.example.com/authorize"}""")
    }

    @Test(expected = IOException::class)
    fun `a non-https endpoint is refused`() {
        OidcDiscovery.parse(
            """{"authorization_endpoint":"http://login.example.com/authorize","token_endpoint":"https://login.example.com/token"}""",
        )
    }

    @Test
    fun `pkce S256 matches RFC 7636 appendix B`() {
        val pkce = Pkce.fromVerifier("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", pkce.challenge)
    }

    @Test
    fun `id token expiry comes from the exp claim`() {
        val enc = Base64.getUrlEncoder().withoutPadding()
        val payload = enc.encodeToString("""{"sub":"x","exp":1796382000}""".toByteArray())
        assertEquals(1_796_382_000_000L, IdToken.expiresAtMs("e30.$payload.sig"))
        assertNull(IdToken.expiresAtMs("not-a-jwt"))
    }
}

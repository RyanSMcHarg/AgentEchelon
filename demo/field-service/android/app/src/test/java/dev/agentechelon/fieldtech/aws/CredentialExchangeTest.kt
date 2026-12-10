package dev.agentechelon.fieldtech.aws

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class CredentialExchangeTest {
    private val arn = "arn:aws:chime:us-east-1:111122223333:app-instance/inst-1/user/person-abc123"

    @Test
    fun `device id is the segment after user in the userArn`() {
        assertEquals("person-abc123", CredentialExchange.personIdFromUserArn(arn))
    }

    @Test(expected = IllegalArgumentException::class)
    fun `a userArn without a user segment is refused`() {
        CredentialExchange.personIdFromUserArn("arn:aws:chime:us-east-1:111122223333:app-instance/inst-1")
    }

    @Test(expected = IllegalArgumentException::class)
    fun `a userArn with an empty person id is refused`() {
        CredentialExchange.personIdFromUserArn("arn:aws:chime:us-east-1:111122223333:app-instance/inst-1/user/")
    }

    @Test
    fun `parses the exchange answer in STS casing`() {
        val body = """
            {"credentials":{"AccessKeyId":"ASIAEXAMPLE","SecretAccessKey":"secret","SessionToken":"token",
             "Expiration":"2026-12-04T11:00:00Z"},"userArn":"$arn","tier":"field"}
        """.trimIndent()
        val session = CredentialExchange.parse(body)
        assertEquals(AwsCredentials("ASIAEXAMPLE", "secret", "token"), session.credentials)
        assertEquals("person-abc123", session.personId)
        assertEquals(Instant.parse("2026-12-04T11:00:00Z").toEpochMilli(), session.expiresAtMs)
    }

    @Test
    fun `expiration as epoch seconds or milliseconds`() {
        fun parse(expiration: String) = CredentialExchange.parse(
            """{"credentials":{"AccessKeyId":"a","SecretAccessKey":"s","SessionToken":"t","Expiration":$expiration},"userArn":"$arn"}""",
        ).expiresAtMs
        assertEquals(1_796_382_000_000L, parse("1796382000"))
        assertEquals(1_796_382_000_000L, parse("1796382000000"))
    }

    @Test
    fun `near expiry re-exchanges two minutes early, never without a known expiry`() {
        val creds = AwsCredentials("a", "s", "t")
        val session = PositionSession(creds, expiresAtMs = 1_000_000L, personId = "p")
        assertFalse(session.nearExpiry(nowMs = 1_000_000L - 120_001L))
        assertTrue(session.nearExpiry(nowMs = 1_000_000L - 120_000L))
        assertFalse(PositionSession(creds, 0L, "p").nearExpiry(Long.MAX_VALUE))
    }

    @Test
    fun `asks for the position capability alone`() {
        assertEquals("""{"capabilities":["position"]}""", CredentialExchange.REQUEST_BODY)
    }

    @Test
    fun `a missing expiration reads as unknown`() {
        assertEquals(0L, CredentialExchange.expirationMs(null))
    }
}

package dev.agentechelon.fieldtech.aws

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import java.time.Instant

class SigV4SignerTest {
    private val example = AwsCredentials("AKIDEXAMPLE", "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY")

    /** AWS's published SigV4 test suite, `get-vanilla`. */
    @Test
    fun `get-vanilla matches the AWS test suite`() {
        val now = Instant.parse("2015-08-30T12:36:00Z")
        val headers = SigV4Signer("service", "us-east-1").sign(
            method = "GET",
            host = "example.amazonaws.com",
            path = "/",
            headers = emptyMap(),
            body = ByteArray(0),
            credentials = example,
            now = now,
        )

        val canonical = SigV4Signer.canonicalRequest(
            "GET", "/", emptyMap(),
            mapOf("host" to "example.amazonaws.com", "x-amz-date" to "20150830T123600Z"),
            SigV4Signer.hex(SigV4Signer.sha256(ByteArray(0))),
        )
        assertEquals(
            "GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n" +
                "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            canonical,
        )
        assertEquals(
            "AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\n" +
                "bb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63",
            SigV4Signer.stringToSign("20150830T123600Z", "20150830/us-east-1/service/aws4_request", canonical),
        )
        assertEquals("20150830T123600Z", headers["X-Amz-Date"])
        assertFalse(headers.containsKey("X-Amz-Security-Token"))
        assertEquals(
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, " +
                "SignedHeaders=host;x-amz-date, " +
                "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
            headers["Authorization"],
        )
    }

    /** The signing-key derivation example in the AWS SigV4 documentation. */
    @Test
    fun `signing key matches the documented derivation`() {
        val key = SigV4Signer.signingKey("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "20120215", "us-east-1", "iam")
        assertEquals("f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d", SigV4Signer.hex(key))
    }

    /**
     * The request this app sends, with a session token. The expected signature was computed with the
     * AWS SDK for JavaScript's signer (@smithy/signature-v4, payload checksum header off) for the same
     * request, as an independent implementation.
     */
    @Test
    fun `geo positions request with a session token matches the AWS SDK signer`() {
        val body = """{"Updates":[{"DeviceId":"person-1","Position":[-122.3321,47.6062],""" +
            """"SampleTime":"2026-12-04T10:15:30.120Z","Accuracy":{"Horizontal":5.0}}]}"""
        val headers = SigV4Signer("geo", "us-east-1").sign(
            method = "POST",
            host = "tracking.geo.us-east-1.amazonaws.com",
            path = "/tracking/v0/trackers/field-tracker/positions",
            headers = mapOf("Content-Type" to "application/json"),
            body = body.toByteArray(),
            credentials = example.copy(sessionToken = "session-token-example"),
            now = Instant.parse("2026-12-04T10:15:31Z"),
        )
        assertEquals("session-token-example", headers["X-Amz-Security-Token"])
        assertEquals(
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261204/us-east-1/geo/aws4_request, " +
                "SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, " +
                "Signature=d1b0de3ce2fc61ce0e90c06f23af444cf4b0cf68f24057f48f5e056b55888db7",
            headers["Authorization"],
        )
    }

    @Test
    fun `canonical uri encodes each segment again for non-S3 services`() {
        assertEquals("/", SigV4Signer.canonicalUri("/"))
        assertEquals("/a/b-c_d.e~f", SigV4Signer.canonicalUri("/a/b-c_d.e~f"))
        assertEquals("/a%2520b", SigV4Signer.canonicalUri("/a%20b"))
    }
}

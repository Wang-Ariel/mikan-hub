using System.Security.Cryptography;
using System.Text;

namespace OrangeHub.Core.Security;

public sealed record PkcePair(string CodeVerifier, string CodeChallenge);

public static class PkceGenerator
{
    /// <summary>
    /// Generates an RFC 7636 PKCE pair using S256 (SHA-256 + Base64Url without padding).
    /// </summary>
    public static PkcePair CreateS256()
    {
        Span<byte> randomBytes = stackalloc byte[32];
        RandomNumberGenerator.Fill(randomBytes);
        var verifier = Base64UrlEncode(randomBytes);
        var challenge = ComputeS256Challenge(verifier);
        return new PkcePair(verifier, challenge);
    }

    public static string ComputeS256Challenge(string codeVerifier)
    {
        if (string.IsNullOrWhiteSpace(codeVerifier))
        {
            throw new ArgumentException("Code verifier cannot be empty.", nameof(codeVerifier));
        }

        var ascii = Encoding.ASCII.GetBytes(codeVerifier);
        var hash = SHA256.HashData(ascii);
        return Base64UrlEncode(hash);
    }

    public static string Base64UrlEncode(ReadOnlySpan<byte> data)
    {
        return Convert.ToBase64String(data)
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');
    }
}

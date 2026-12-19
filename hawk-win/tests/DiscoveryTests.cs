using System.Net;
using Hawk.Win.Core;
using Xunit;

namespace Hawk.Win.Tests;

public class DiscoveryTests
{
    [Fact]
    public void TailscalePeersUsePeerIpv4AddressesOnly()
    {
        var output = """
            {
              "Self": { "TailscaleIPs": ["100.64.0.2", "fd7a:115c:a1e0::2"] },
              "Peer": {
                "a": { "TailscaleIPs": ["100.64.0.5", "fd7a:115c:a1e0::5"] },
                "b": { "TailscaleIPs": ["100.64.0.3", "100.64.0.5", "not-an-ip"] },
                "c": { "TailscaleIPs": [] },
                "d": {}
              }
            }
            """;
        Assert.Equal(
            [IPAddress.Parse("100.64.0.3"), IPAddress.Parse("100.64.0.5")],
            Discovery.ParseTailscalePeers(output));
    }

    [Theory]
    [InlineData("")]
    [InlineData("not json")]
    [InlineData("{\"Peer\":null}")]
    public void TailscalePeersIgnoreInvalidStatus(string output) => Assert.Empty(Discovery.ParseTailscalePeers(output));
}

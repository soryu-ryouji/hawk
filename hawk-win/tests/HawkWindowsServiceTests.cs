using System.Diagnostics;
using System.IO;
using Hawk.Win.Core;
using Xunit;

public sealed class HawkWindowsServiceTests
{
    [Fact]
    public void ParsesServiceEntryAndBuildsMatchingScCommand()
    {
        var options = HawkServiceOptions.Parse(["--service", "--root", "agent", "--library", "library", "--port", "27400"]);
        Assert.Equal(27400, options.Port);
        Assert.Equal(Path.GetFullPath("agent"), options.Root);
        Assert.Equal(Path.GetFullPath("library"), options.Library);

        var command = HawkAgentService.ServiceCommand(@"C:\Program Files\Hawk\hawk.exe", options.Root, options.Library, options.Port);
        var arguments = command.ArgumentList.ToArray();
        Assert.Contains("--service", arguments[3]);
        Assert.Contains("--library", arguments[3]);
        Assert.Contains("27400", arguments[3]);
        Assert.Equal("binPath=", arguments[2]);
    }

    [Fact]
    public void ServiceCredentialIsStableAndNotExposedInArguments()
    {
        var work = Directory.CreateTempSubdirectory("hawk-service-options-");
        try
        {
            var options = new HawkServiceOptions(work.FullName, work.FullName, 27371);
            var first = options.CreateStartInfo();
            var second = options.CreateStartInfo();
            var token = first.Environment["HAWK_ADMIN_TOKEN"]!;
            Assert.Equal(64, token.Length);
            Assert.Equal(token, second.Environment["HAWK_ADMIN_TOKEN"]);
            Assert.DoesNotContain(token, string.Join(" ", first.ArgumentList));
        }
        finally
        {
            Directory.Delete(work.FullName, true);
        }
    }

    [Fact]
    public void ServiceStartsAndStopsRealChildProcess()
    {
        var work = Directory.CreateTempSubdirectory("hawk-service-lifecycle-");
        try
        {
            using var service = new TestService(new HawkAgent(work.FullName), () => new ProcessStartInfo("cmd.exe")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                Arguments = "/d /c ping 127.0.0.1 -n 30 >nul"
            });
            service.StartAgent();
            Assert.Equal("running", service.Agent.State.Status);
            service.StopAgent();
            Assert.Equal("stopped", service.Agent.State.Status);
        }
        finally
        {
            Directory.Delete(work.FullName, true);
        }
    }

    private sealed class TestService(HawkAgent agent, Func<ProcessStartInfo> start) : HawkWindowsService(agent, start)
    {
        public HawkAgent Agent { get; } = agent;
        public void StartAgent() => OnStart([]);
        public void StopAgent() => OnStop();
    }
}

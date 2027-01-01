using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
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
            Assert.False(string.IsNullOrEmpty(first.Environment["HAWK_HEALTH_INSTANCE"]));
            Assert.NotEqual(first.Environment["HAWK_HEALTH_INSTANCE"], second.Environment["HAWK_HEALTH_INSTANCE"]);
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

    [Fact]
    public async Task HealthProbeRejectsAnotherProcessOnTheSamePort()
    {
        var work = Directory.CreateTempSubdirectory("hawk-service-health-");
        var listener = new TcpListener(IPAddress.Loopback, 0);
        Process? child = null;
        try
        {
            listener.Start();
            var port = ((IPEndPoint)listener.LocalEndpoint).Port;
            var server = Task.Run(async () =>
            {
                using var client = await listener.AcceptTcpClientAsync();
                var stream = client.GetStream();
                _ = await stream.ReadAsync(new byte[4096]);
                await stream.WriteAsync(Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nX-Hawk-Instance: other-instance\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"));
            });
            var options = new HawkServiceOptions(work.FullName, work.FullName, port) { HealthTimeout = TimeSpan.FromSeconds(2) };
            var start = new ProcessStartInfo("cmd.exe") { UseShellExecute = false, CreateNoWindow = true, Arguments = "/d /c ping 127.0.0.1 -n 30 >nul" };
            start.Environment["HAWK_HEALTH_INSTANCE"] = "expected-instance";
            child = Process.Start(start);
            var healthy = await options.WaitForHealthAsync(child!, CancellationToken.None);
            await HawkAgent.StopChildAsync(child!);
            listener.Stop();
            try { await server; } catch { }
            Assert.False(healthy);
        }
        finally
        {
            if (child is not null) await HawkAgent.StopChildAsync(child);
            child?.Dispose();
            listener.Stop();
            Directory.Delete(work.FullName, true);
        }
    }

    [Fact]
    public async Task SupervisorRestartsChildThatFailsHealthProbe()
    {
        var work = Directory.CreateTempSubdirectory("hawk-service-unhealthy-");
        var reservation = new TcpListener(IPAddress.Loopback, 0);
        reservation.Start();
        var port = ((IPEndPoint)reservation.LocalEndpoint).Port;
        reservation.Stop();
        var agent = new HawkAgent(work.FullName);
        var starts = 0;
        try
        {
            var options = new HawkServiceOptions(work.FullName, work.FullName, port) { HealthTimeout = TimeSpan.FromMilliseconds(100) };
            _ = agent.RunAsync(() =>
            {
                Interlocked.Increment(ref starts);
                var start = new ProcessStartInfo("cmd.exe") { UseShellExecute = false, CreateNoWindow = true, Arguments = "/d /c ping 127.0.0.1 -n 30 >nul" };
                start.Environment["HAWK_HEALTH_INSTANCE"] = Guid.NewGuid().ToString("N");
                return start;
            }, CancellationToken.None, options.WaitForHealthAsync);
            var restarted = SpinWait.SpinUntil(() => Volatile.Read(ref starts) >= 2, TimeSpan.FromSeconds(6));
            await agent.DisposeAsync();
            Assert.True(restarted, "unhealthy child was not restarted");
            Assert.Equal("stopped", agent.State.Status);
        }
        finally
        {
            await agent.DisposeAsync();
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

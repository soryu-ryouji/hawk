using System.ServiceProcess;
using Hawk.Win.Core;

namespace Hawk.Win;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length > 0 && args[0] is "--service" or "--update")
        {
            var options = HawkServiceOptions.Parse(args);
            if (args[0] == "--update")
            {
                try { return options.InstallUpdateAsync(CancellationToken.None).GetAwaiter().GetResult().Length > 0 ? 0 : 1; }
                catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
            }
            ServiceBase.Run(new HawkWindowsService(options));
            return 0;
        }
        var app = new App();
        app.InitializeComponent();
        return app.Run();
    }
}

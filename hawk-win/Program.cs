using System.ServiceProcess;
using Hawk.Win.Core;

namespace Hawk.Win;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "--service")
        {
            ServiceBase.Run(new HawkWindowsService(HawkServiceOptions.Parse(args)));
            return 0;
        }
        var app = new App();
        app.InitializeComponent();
        return app.Run();
    }
}

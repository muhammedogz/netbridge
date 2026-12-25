using System.Reflection;
using System.Reflection.Emit;

namespace Fixtures;

/// <summary>Loads assemblies by the names that clients have which don't use HttpClient's own handler.</summary>
public static class Unseen
{
    public static async Task<int> Run(string[] args)
    {
        foreach (var name in args) AssemblyBuilder.DefineDynamicAssembly(new AssemblyName(name), AssemblyBuilderAccess.Run);
        Console.WriteLine(await new HttpClient().GetStringAsync($"{Cases.Origin}/json?after"));
        return 0;
    }
}

using Mono.Cecil;
using Mono.Cecil.Cil;
using Mono.Cecil.Rocks;

namespace Fixtures;

/// <summary>
/// Makes a copy of the agent whose methods can be told to fail: `app weaver netbridge-agent.dll copy.dll`. Each begins
/// with `if (Fault.Current == number) { Fault.Hits++; throw new Exception("a fault"); }`.
/// </summary>
public static class Weaver
{
    public static Task<int> Run(string[] args)
    {
        using var module = ModuleDefinition.ReadModule(args[0]);
        var fault = new TypeDefinition("Netbridge", "Fault", TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Sealed | TypeAttributes.BeforeFieldInit, module.TypeSystem.Object);
        FieldDefinition Field(string name, TypeReference type)
        {
            var field = new FieldDefinition(name, FieldAttributes.Public | FieldAttributes.Static, type);
            fault.Fields.Add(field);
            return field;
        }
        var (current, hits, names) = (Field("Current", module.TypeSystem.Int32), Field("Hits", module.TypeSystem.Int32), Field("Methods", module.TypeSystem.String.MakeArrayType()));
        var error = module.ImportReference(typeof(Exception).GetConstructor(new[] { typeof(string) }));
        // The reference is to the assembly that the agent was built against, not to the one that this runs with.
        error.DeclaringType.Scope = module.TypeSystem.CoreLibrary;

        var methods = new List<string>();
        foreach (var type in module.GetTypes().ToList())
        {
            foreach (var method in type.Methods)
            {
                // Constructors of classes run once, and an error in there stays. The compiler's own classes are for lambdas and for what waits.
                if (!method.HasBody || method.IsConstructor && method.IsStatic || type.Name.StartsWith("<>c") && method.IsConstructor) continue;
                methods.Add(NameOf(type, method));
                var body = method.Body;
                body.SimplifyMacros();
                var (il, first) = (body.GetILProcessor(), body.Instructions[0]);
                foreach (var one in new[]
                {
                    il.Create(OpCodes.Ldsfld, current), il.Create(OpCodes.Ldc_I4, methods.Count), il.Create(OpCodes.Bne_Un, first),
                    il.Create(OpCodes.Ldsfld, hits), il.Create(OpCodes.Ldc_I4_1), il.Create(OpCodes.Add), il.Create(OpCodes.Stsfld, hits),
                    il.Create(OpCodes.Ldstr, "a fault"), il.Create(OpCodes.Newobj, error), il.Create(OpCodes.Throw),
                }) il.InsertBefore(first, one);
                body.OptimizeMacros();
            }
        }

        var start = new MethodDefinition(".cctor", MethodAttributes.Private | MethodAttributes.Static | MethodAttributes.HideBySig | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName, module.TypeSystem.Void);
        var code = start.Body.GetILProcessor();
        code.Emit(OpCodes.Ldc_I4, methods.Count);
        code.Emit(OpCodes.Newarr, module.TypeSystem.String);
        for (var i = 0; i < methods.Count; i++)
        {
            code.Emit(OpCodes.Dup);
            code.Emit(OpCodes.Ldc_I4, i);
            code.Emit(OpCodes.Ldstr, methods[i]);
            code.Emit(OpCodes.Stelem_Ref);
        }
        code.Emit(OpCodes.Stsfld, names);
        code.Emit(OpCodes.Ret);
        fault.Methods.Add(start);
        module.Types.Add(fault);
        module.Write(args[1]);
        Console.WriteLine($"{methods.Count} methods");
        return Task.FromResult(0);
    }

    /// <summary>With the class that it is in, also if the compiler has made one of its own for it.</summary>
    private static string NameOf(TypeDefinition type, MethodDefinition method)
    {
        var name = method.Name;
        for (; type.DeclaringType != null; type = type.DeclaringType) name = $"{type.Name}.{name}";
        return $"{type.Name}.{name}";
    }
}

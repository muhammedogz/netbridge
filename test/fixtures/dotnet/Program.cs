using System.Reflection;
using Fixtures;

// app.dll <what> [arguments]: `cases`, `mocks`, `ends` or `faults`, each a class with a Run().
var run = Type.GetType($"Fixtures.{args[0]}", throwOnError: true, ignoreCase: true)!.GetMethod("Run", BindingFlags.Static | BindingFlags.Public)!;
return await (Task<int>)run.Invoke(null, new object[] { args[1..] })!;

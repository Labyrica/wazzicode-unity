using UnityEngine;

namespace UnityVibeOS
{
    /// <summary>
    /// Runs coroutines of the Editor code in play mode. Unity adds no component from an Editor assembly,
    /// so this one has its own. The UNITY_EDITOR constraint of that assembly keeps it out of builds.
    /// </summary>
    [AddComponentMenu("")]
    public sealed class CoroutineHost : MonoBehaviour { }
}

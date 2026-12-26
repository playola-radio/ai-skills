// A test app for audio.smoke.test.ts: once a second the screen flashes white and a 100 ms tone plays,
// so a recording shows whether picture and sound line up.
import AVFoundation
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
  func application(_ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
    let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
    configuration.delegateClass = SceneDelegate.self
    return configuration
  }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  var player: AVAudioPlayer?

  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
    guard let windowScene = scene as? UIWindowScene else { return }
    let controller = UIViewController()
    controller.view.backgroundColor = .black
    let window = UIWindow(windowScene: windowScene)
    window.rootViewController = controller
    window.makeKeyAndVisible()
    self.window = window
    do {
      try AVAudioSession.sharedInstance().setCategory(.playback)
      try AVAudioSession.sharedInstance().setActive(true)
      if let url = Bundle.main.url(forResource: "tone", withExtension: "wav") {
        player = try AVAudioPlayer(contentsOf: url)
        player?.prepareToPlay()
      }
    } catch {
      NSLog("sync fixture: no sound: \(error)")
    }
    Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
      controller.view.backgroundColor = .white
      self?.player?.currentTime = 0
      self?.player?.play()
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { controller.view.backgroundColor = .black }
    }
  }
}

import 'dart:async';
import 'dart:convert';

import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_database/firebase_database.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

const String _supabaseUrl = 'https://dpqkuqmggomliyfbqapc.supabase.co';
const String _supabasePublishableKey = 'sb_publishable_sUSJ-Z8vQ5WkXlPo3fDnew_PWfS65nb';

class AppNotificationService {
  AppNotificationService._();

  static final FirebaseMessaging _messaging = FirebaseMessaging.instance;
  static final FlutterLocalNotificationsPlugin _local = FlutterLocalNotificationsPlugin();
  static StreamSubscription<User?>? _authSubscription;
  static StreamSubscription<String>? _tokenSubscription;
  static bool _initialized = false;
  static String? _activeUid;
  static String? _activeTokenKey;
  static const AndroidNotificationChannel _channel = AndroidNotificationChannel(
    'adabi_notifications',
    'ادبي خزانه خبرتیاوې',
    description: 'د نویو شعرونو او انځورونو خبرتیاوې',
    importance: Importance.high,
  );

  static Future<void> initialize() async {
    if (_initialized) return;
    _initialized = true;
    await _local.initialize(
      const InitializationSettings(
        android: AndroidInitializationSettings('@mipmap/ic_launcher'),
      ),
    );
    final androidPlugin = _local.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();
    await androidPlugin?.createNotificationChannel(_channel);

    FirebaseMessaging.onMessage.listen(_showForegroundNotification);
    _authSubscription = FirebaseAuth.instance.authStateChanges().listen(_registerCurrentUser);
    _tokenSubscription = _messaging.onTokenRefresh.listen((token) {
      final user = FirebaseAuth.instance.currentUser;
      if (user != null) _saveToken(user.uid, token);
    });
    final user = FirebaseAuth.instance.currentUser;
    if (user != null) await _registerCurrentUser(user);
  }

  static Future<void> _showForegroundNotification(RemoteMessage message) async {
    final notification = message.notification;
    if (notification == null) return;
    await _local.show(
      message.hashCode,
      notification.title ?? 'ادبي خزانه',
      notification.body ?? '',
      NotificationDetails(
        android: AndroidNotificationDetails(
          _channel.id,
          _channel.name,
          channelDescription: _channel.description,
          importance: Importance.high,
          priority: Priority.high,
          icon: '@mipmap/ic_launcher',
        ),
      ),
    );
  }

  static Future<bool> _requestPermission() async {
    final settings = await _messaging.requestPermission(
      alert: true, badge: true, sound: true, provisional: false,
    );
    return settings.authorizationStatus == AuthorizationStatus.authorized ||
        settings.authorizationStatus == AuthorizationStatus.provisional;
  }

  static Future<void> _registerCurrentUser(User? user) async {
    if (user == null) {
      if (_activeUid != null && _activeTokenKey != null) {
        try { await FirebaseDatabase.instance.ref('fcm_tokens/$_activeUid/$_activeTokenKey').remove(); } catch (_) {}
      }
      _activeUid = null;
      _activeTokenKey = null;
      return;
    }
    try {
      if (_activeUid != null && _activeUid != user.uid && _activeTokenKey != null) {
        try { await FirebaseDatabase.instance.ref('fcm_tokens/$_activeUid/$_activeTokenKey').remove(); } catch (_) {}
      }
      final local = await SharedPreferences.getInstance();
      final poemEnabled = local.getBool('poem_notifications_enabled') ?? true;
      final imageEnabled = local.getBool('image_notifications_enabled') ?? true;
      final prefRef = FirebaseDatabase.instance.ref('notification_preferences/${user.uid}');
      final prefs = await prefRef.get();
      if (!prefs.child('poems').exists) await prefRef.child('poems').set(poemEnabled);
      if (!prefs.child('images').exists) await prefRef.child('images').set(imageEnabled);
      final allowed = await _requestPermission();
      if (!allowed) return;
      final token = await _messaging.getToken();
      if (token != null && token.isNotEmpty) await _saveToken(user.uid, token);
    } catch (_) {
      // Push registration must never prevent normal app startup.
    }
  }

  static Future<void> _saveToken(String uid, String token) async {
    final key = base64Url.encode(utf8.encode(token)).replaceAll('=', '');
    await FirebaseDatabase.instance.ref('fcm_tokens/$uid/$key').set(token);
    _activeUid = uid;
    _activeTokenKey = key;
  }

  static Future<void> setPreference(String type, bool enabled) async {
    if (type != 'poems' && type != 'images') return;
    final user = FirebaseAuth.instance.currentUser;
    if (enabled) {
      final allowed = await _requestPermission();
      if (!allowed) throw Exception('د خبرتیاوو اجازه په موبایل کې فعاله کړئ.');
      if (user != null) {
        final token = await _messaging.getToken();
        if (token != null) await _saveToken(user.uid, token);
      }
    }
    if (user != null) {
      await FirebaseDatabase.instance.ref('notification_preferences/${user.uid}/$type').set(enabled);
    }
  }

  static Future<String?> sendBroadcast({
    required String type,
    required String eventId,
    required String title,
    required String body,
  }) async {
    if (type != 'poems' && type != 'images') return null;
    final user = FirebaseAuth.instance.currentUser;
    if (user == null || user.isAnonymous) return null;
    try {
      final idToken = await user.getIdToken();
      final response = await http.post(
        Uri.parse('$_supabaseUrl/functions/v1/send-push'),
        headers: {
          'Content-Type': 'application/json',
          'apikey': _supabasePublishableKey,
          'Authorization': 'Bearer $idToken',
        },
        body: jsonEncode({'type': type, 'eventId': eventId, 'title': title, 'body': body}),
      ).timeout(const Duration(seconds: 25));
      if (response.statusCode < 200 || response.statusCode >= 300) {
        return 'HTTP ${response.statusCode}: ${response.body}';
      }
      return null;
    } catch (e) {
      // Return the error so the upload screen can distinguish upload success
      // from notification delivery failure.
      return e.toString();
    }
  }

  static Future<void> dispose() async {
    await _authSubscription?.cancel();
    await _tokenSubscription?.cancel();
  }
}

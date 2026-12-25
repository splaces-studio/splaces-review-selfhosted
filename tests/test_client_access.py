"""Access boundaries with fresh projects, fake media, and signed sessions."""
import json
import unittest

import test_server as f


PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="


class ClientAccess(unittest.TestCase):
    def setUp(self):
        f.AppTest.setUp(self)
        f.AppTest.make_video(self)
        self.team = self.client
        self.links = self.project["clientTokens"]
        self.guest = f.Client(self.store)
        self.view = f.Client(self.store)
        for client, mode in [(self.guest, "client"), (self.view, "view")]:
            self.assertEqual(client.login(self.links[mode])["access"], mode)
        self.note["images"] = [dict(data=PNG, mime="image/png")]
        self.team.request("POST", self.comments, self.note, status=201)
        self.public = dict(self.note, id=f.uid(), author="Client", text="New comment")
        self.sent = self.guest.request("POST", self.comments, self.public, status=201)
        self.vid = self.video["id"]
        self.owner.request("POST", self.url + "/videos/" + self.vid + "/poster",
                           f.PHOTO, {"Content-Type": "image/jpeg"})
        self.store.previews.encoder = None
        (self.store.media / (self.vid + ".preview.mp4")).write_bytes(f.MOVIE)

    def upload(self, version="v8", title="Harbor"):
        args = f.urllib.parse.urlencode(dict(title=title, version=version, duration=11))
        return self.owner.request("POST", self.url + "/videos?" + args, f.MOVIE, self.video_type, 201)

    def attachments(self, note):
        stem = "/" + self.pid + "/" + note["id"]
        return ["/voice" + stem, "/image" + stem + "/0", "/image" + stem + "/0?thumb=1"]

    def test_sanitized_project_and_media(self):
        for who in [self.view, self.guest, f.Client(self.store, self.links["client"])]:
            data = who.request("GET", self.url)
            expected = dict(self.sent, mine=who is self.guest)
            self.assertEqual(data["comments"], [] if who is self.view else [expected])
            for value in [self.token, self.key, *self.links.values(), self.note["id"], self.video["filename"],
                          self.video["version"]]:
                self.assertNotIn(value, json.dumps(data, ensure_ascii=False))
            self.assertEqual(who.request("GET", self.media + ".jpg"), f.PHOTO)
            self.assertEqual(who.request("GET", self.media + ".preview.mp4"), f.MOVIE)
            self.assertEqual(who.request("GET", self.media + ".mp4", headers={"Range":"bytes=2-7"}, status=206),
                             f.MOVIE[2:8])
            for path in self.attachments(self.note):
                who.request("GET", path, status=404)
            for path in self.attachments(self.public):
                who.request("GET", path, status=404 if who is self.view else 200)
            who.request("GET", "/api/projects", status=403)
            who.request("POST", self.url + "/rotate", {}, status=403)
            who.request("POST", self.url + "/videos", {}, status=403)
            who.request("POST", self.url + "/videos/" + self.vid + "/copy-comments", {}, status=403)
        self.assertTrue(self.sent["clientVisible"])
        self.assertEqual(len(self.team.request("GET", self.url)["comments"]), 2)

    def test_change_points_only_for_team_and_only_on_this_project(self):
        private = self.store.data / "changes"
        private.mkdir()
        path = private / (self.pid + ".json")
        point = {"frame": 4, "text": "Pronunciation updated"}
        path.write_text(json.dumps({self.vid: [dict(point, ignored="x"), None, {},
                                               dict(point, frame=True), dict(point, frame=-1),
                                               dict(point, frame=500000), dict(point, text=" ")],
                                    f.uid(): [point]}))
        for who in [self.team, self.owner]:
            payload = who.request("GET", self.url)
            self.assertEqual(payload["project"]["changes"], {self.vid: [point]})
            self.assertEqual(len(payload["comments"]), 2)
        for who in [self.guest, self.view]:
            payload = who.request("GET", self.url)
            self.assertNotIn("changes", payload["project"])
            self.assertNotIn(point["text"], json.dumps(payload, ensure_ascii=False))
        path.write_text("invalid")
        self.assertEqual(self.team.request("GET", self.url)["project"]["changes"], {})

    def test_view_cannot_write_or_change_role(self):
        self.view.device = self.guest.device
        for method, tail, body in [("POST","",dict(self.public,id=f.uid())),
                                   ("DELETE","/"+self.public["id"],None),
                                   ("PATCH","/"+self.public["id"],{"text":"x"}),
                                   ("POST","/"+self.public["id"]+"/restore",{"undo":"x"})]:
            self.view.request(method, self.comments+tail, body, status=403)
        for client in (self.view, f.Client(self.store, self.links["view"])):
            for mode in ("client", "team"):
                client.request("GET", self.url, headers={"X-Access":mode}, status=403)
                client.request("GET", self.media + ".mp4?access=" + mode, status=403)
        other = self.owner.request("POST", "/api/projects", {"title":"Other"}, status=201)
        self.guest.request("GET", "/api/projects/"+other["id"], status=403)

    def test_thread_boundary_and_deletion(self):
        self.guest.device = self.team.device
        path = self.comments + "/" + self.note["id"]
        self.guest.request("PATCH", path, {"text":"x"}, status=404)
        self.guest.request("DELETE", path, status=404)
        self.guest.request("POST", self.comments, self.note, status=404)
        self.guest.request("POST", self.comments, dict(self.public,id=f.uid(),parentId=self.note["id"]), status=404)
        response = dict(self.public, id=f.uid(), parentId=self.public["id"], author="Team")
        self.team.request("POST", self.comments, response, status=409)
        self.team.request("POST", self.comments, dict(response,clientReply=True), status=201)
        self.team.request("POST", self.comments, dict(self.note,id=f.uid(),clientVisible=True),status=201)
        self.assertEqual(len(self.guest.request("GET", self.url)["comments"]),2)
        token = self.team.request("DELETE",path)
        self.guest.request("POST",path+"/restore",token,status=404)
        self.team.request("POST",path+"/restore",token)
        path = self.comments + "/" + self.public["id"]
        self.guest.device = None
        self.guest.request("DELETE",path,status=403)
        self.owner.request("PATCH",path,{"resolved":True})
        undo = self.owner.request("DELETE",path)
        self.assertIsNone(self.guest.request("GET",self.url)["comments"][0]["parentId"])
        self.owner.request("POST",path+"/restore",undo)
        self.assertEqual(self.guest.request("GET",self.url)["comments"][1]["parentId"],self.public["id"])

    def test_latest_by_title_and_fresh_discussion(self):
        key = self.guest.request("GET",self.url)["project"]["videos"][0]["filmKey"]
        second = self.upload(title="Port")
        newest = self.upload(version="Edit 2")
        copy = self.owner.request("POST",self.url+"/videos/"+newest["id"]+"/copy-comments",
                                  {"ids":[self.public["id"]], "sourceId":self.vid})
        self.assertFalse(copy["comments"][0]["clientVisible"])
        for who in (self.guest,self.view):
            result = who.request("GET",self.url)
            self.assertEqual(result["comments"],[])
            self.assertEqual([v["id"] for v in result["project"]["videos"]],[newest["id"],second["id"]])
            self.assertEqual(result["project"]["videos"][0]["filmKey"],key)
            for path in [self.media+ext for ext in (".mp4",".preview.mp4",".jpg")]+self.attachments(self.public):
                who.request("GET",path,headers={"Range":"bytes=0-120"},status=404)
                who.request("HEAD",path,status=404)
        self.guest.request("POST",self.comments,self.public,status=404)
        self.guest.request("PATCH",self.comments+"/"+self.public["id"],{"text":"x"},status=404)
        self.guest.request("DELETE",self.comments+"/"+self.public["id"],status=404)
        self.assertEqual(len(self.team.request("GET",self.url)["project"]["videos"]),3)
        self.team.request("GET",self.media+".mp4")

    def test_mixed_tabs_and_independent_revocation(self):
        mixed = f.Client(self.store)
        for token in (self.key,self.token,self.links["client"],self.links["view"]):
            mixed.login(token)
        self.assertIn("clientTokens",mixed.request("GET",self.url)["project"])
        for mode,count in (("team",2),("client",1),("view",0)):
            data=mixed.request("GET",self.url,headers={"X-Access":mode})
            self.assertEqual(len(data["comments"]),count)
            self.assertNotIn("clientTokens",data["project"])
        mixed.request("GET",self.attachments(self.note)[0]+"?access=view",status=404)
        change=self.owner.request("POST",self.url+"/rotate",{"scope":"client"})
        self.assertNotEqual(change["clientTokens"]["client"],self.links["client"])
        self.assertEqual(change["clientTokens"]["view"],self.links["view"])
        self.assertEqual(change["token"],self.token)
        self.view.request("GET",self.url)
        self.guest.request("GET",self.url,status=403)
        self.guest.login(self.links["client"],status=403)
        self.guest.login(change["clientTokens"]["client"])
        self.assertEqual(len(self.guest.request("GET",self.url)["comments"]),1)
        self.owner.request("POST",self.url+"/rotate",{})
        for who in (self.view,self.guest,self.team):
            who.request("GET",self.url,status=403)

    def test_migration_preserves_existing_team_data(self):
        with self.store.connect(write=True) as db:
            db.execute("ALTER TABLE comments DROP COLUMN client_visible")
            db.execute("DROP TABLE client_links")
        upgraded=f.server.Store(self.root)
        obj=f.Client(upgraded,self.key).request("GET",self.url)
        self.assertEqual(obj["project"]["token"],self.token)
        self.assertEqual(len(obj["comments"]),2)
        for mode in ("client","view"):
            token=obj["project"]["clientTokens"][mode]
            self.assertEqual(f.Client(upgraded,token).request("GET",self.url)["comments"],[])
        again=f.server.Store(self.root)
        self.assertEqual(f.Client(again,self.key).request("GET",self.url)["project"],obj["project"])
